//! Match only opaque scope, holder and revision keys. Paths and descriptions
//! stay with the host, which applies workspace-relative display rules.
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Projection {
    leases: Vec<(String, String)>,
    artifacts: Vec<(String, String, Option<f64>, String, bool)>,
    groups: Vec<(Vec<String>, Vec<String>)>,
    nodes: Vec<Vec<String>>,
    group_limit: usize,
    node_limit: usize,
    artifact_limit: usize,
}

pub(super) fn project(input: &Value) -> Result<Value, String> {
    let data = Projection::deserialize(input).map_err(|e| e.to_string())?;
    let mut by_holder = HashMap::<&str, Vec<usize>>::new();
    let mut by_scope = HashMap::<&str, Vec<usize>>::new();
    for (i, (scope, holder)) in data.leases.iter().enumerate() {
        by_holder.entry(holder).or_default().push(i);
        by_scope.entry(scope).or_default().push(i);
    }
    let matching = |scopes: &[String], holders: &[String], limit: usize| {
        let mut ids: Vec<usize> = scopes
            .iter()
            .filter_map(|s| by_scope.get(s.as_str()))
            .chain(holders.iter().filter_map(|h| by_holder.get(h.as_str())))
            .flatten()
            .copied()
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids.truncate(limit);
        ids
    };
    let nodes: Vec<_> = data
        .nodes
        .iter()
        .map(|ids| matching(&[], ids, data.node_limit))
        .collect();
    let mut artifacts = HashMap::<&str, Vec<usize>>::new();
    for (i, a) in data.artifacts.iter().enumerate() {
        artifacts.entry(&a.0).or_default().push(i);
    }
    let mut groups = Vec::with_capacity(data.groups.len());
    for (scopes, holders) in &data.groups {
        let mut latest = HashMap::<&str, usize>::new();
        let mut keys = Vec::new();
        for &i in scopes
            .iter()
            .filter_map(|s| artifacts.get(s.as_str()))
            .flatten()
        {
            let row = &data.artifacts[i];
            let best = latest.entry(&row.1).or_insert_with(|| {
                keys.push(row.1.as_str());
                i
            });
            if matches!((row.2, data.artifacts[*best].2), (Some(a), Some(b)) if a > b) {
                *best = i;
            }
        }
        let mut selected: Vec<usize> = keys
            .iter()
            .map(|k| latest[*k])
            .filter(|i| data.artifacts[*i].4)
            .collect();
        selected.sort_by(|a, b| data.artifacts[*b].3.cmp(&data.artifacts[*a].3));
        // Preserve the whole cutoff tie. The host uses localeCompare for ids.
        let mut n = data.artifact_limit;
        while n > 0
            && n < selected.len()
            && data.artifacts[selected[n - 1]].3 == data.artifacts[selected[n]].3
        {
            n += 1;
        }
        selected.truncate(n);
        groups.push(
            json!({"leases":matching(scopes, holders, data.group_limit), "artifacts":selected}),
        );
    }
    Ok(json!({"groups":groups,"nodes":nodes}))
}
