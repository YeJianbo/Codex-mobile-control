//! Sidebar family aggregation: input `{"roots":[...], "edges":[[child,parent],...],
//! "linked":[[child,parent],...], "key":"..."}`, output the family ids as a
//! string array in the JS `threadFamilyIds` insertion order.
//!
//! `edges` are the compact subagent relations (thread groups first, then
//! desktop rows, in the caller's original order); `linked` are the fresh
//! cross-harness relations for this request, appended after `edges`. When
//! `key` is present together with `edges`, the built graph is cached under
//! that key so later requests with the same source batch can send only
//! `{roots, key, linked}`. A key-only request whose graph is not cached
//! (worker restart or eviction) returns {cacheMiss:true}. Only this reply
//! asks the caller to resend the edges.
//!
//! Semantics mirror `threadFamilyIds` exactly: the first parent seen for a
//! child wins the ancestor chain, but the child is a descendant of every
//! parent it was ever connected to; ancestors join without opening their own
//! subtrees; cycles terminate via the family set.

use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

const MAX_ROOTS: usize = 262_144;
const MAX_EDGES: usize = 1_000_000;
const MAX_CACHED_GRAPHS: usize = 8;

#[derive(Default)]
struct Graph {
    parent_first: HashMap<String, String>,
    children: HashMap<String, Vec<String>>,
}

struct GraphCache {
    graphs: HashMap<String, Arc<Graph>>,
    order: VecDeque<String>,
}

fn graph_cache() -> &'static Mutex<GraphCache> {
    static CACHE: OnceLock<Mutex<GraphCache>> = OnceLock::new();
    CACHE.get_or_init(|| {
        Mutex::new(GraphCache {
            graphs: HashMap::new(),
            order: VecDeque::new(),
        })
    })
}

fn lock_cache() -> std::sync::MutexGuard<'static, GraphCache> {
    graph_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn parse_edges(value: &Value, field: &str) -> Result<Vec<(String, String)>, String> {
    let items = value
        .as_array()
        .ok_or_else(|| format!("sidebar_family: input.{field} must be an array"))?;
    if items.len() > MAX_EDGES {
        return Err(format!("sidebar_family: input.{field} exceeds {MAX_EDGES} entries"));
    }
    let mut edges = Vec::with_capacity(items.len());
    for item in items {
        let pair = item
            .as_array()
            .filter(|pair| pair.len() == 2)
            .ok_or_else(|| format!("sidebar_family: input.{field} entries must be [child,parent] pairs"))?;
        let (child, parent) = match (&pair[0], &pair[1]) {
            (Value::String(child), Value::String(parent)) => (child.clone(), parent.clone()),
            _ => return Err(format!("sidebar_family: input.{field} entries must be string pairs")),
        };
        // Mirror JS connect(): no parent, or a self-parent, creates no edge.
        if parent.is_empty() || child == parent {
            continue;
        }
        edges.push((child, parent));
    }
    Ok(edges)
}

fn build_graph(edges: &[(String, String)]) -> Graph {
    let mut graph = Graph::default();
    for (child, parent) in edges {
        graph
            .parent_first
            .entry(child.clone())
            .or_insert_with(|| parent.clone());
        graph.children.entry(parent.clone()).or_default().push(child.clone());
    }
    graph
}

fn store_graph(key: &str, graph: Arc<Graph>) {
    let mut cache = lock_cache();
    if cache.graphs.insert(key.to_string(), graph).is_none() {
        cache.order.push_back(key.to_string());
    } else if let Some(pos) = cache.order.iter().position(|k| k == key) {
        let key = cache.order.remove(pos).unwrap_or_default();
        cache.order.push_back(key);
    }
    while cache.graphs.len() > MAX_CACHED_GRAPHS {
        let Some(oldest) = cache.order.pop_front() else {
            break;
        };
        cache.graphs.remove(&oldest);
    }
}

fn load_graph(key: &str) -> Option<Arc<Graph>> {
    let mut cache = lock_cache();
    let graph = cache.graphs.get(key)?.clone();
    if let Some(pos) = cache.order.iter().position(|k| k == key) {
        if let Some(hit) = cache.order.remove(pos) {
            cache.order.push_back(hit);
        }
    }
    Some(graph)
}

fn family_ids(roots: &[String], base: &Graph, linked: &[(String, String)]) -> Vec<String> {
    // Linked edges append after the cached subagent edges: a linked parent
    // only wins the ancestor chain when the child has no subagent parent yet
    // (and the first linked parent wins among linked edges), while every
    // linked edge still contributes a descendant relation.
    let mut linked_parent: HashMap<String, String> = HashMap::new();
    let mut linked_children: HashMap<String, Vec<String>> = HashMap::new();
    for (child, parent) in linked {
        linked_children.entry(parent.clone()).or_default().push(child.clone());
        if !base.parent_first.contains_key(child) {
            linked_parent.entry(child.clone()).or_insert_with(|| parent.clone());
        }
    }
    let parent_of = |id: &str| -> Option<&String> {
        linked_parent.get(id).or_else(|| base.parent_first.get(id))
    };

    // Roots and graph storage live for this entire walk. Own only the output
    // strings, and walk shared ancestor chains once, even for many siblings.
    let mut family: HashSet<&String> = HashSet::new();
    let mut order = Vec::new();
    let mut pending = VecDeque::new();
    for root in roots {
        if !family.insert(root) {
            continue;
        }
        order.push(root.clone());
        pending.push_back(root);
        let mut parent = parent_of(root);
        while let Some(p) = parent {
            if !family.insert(p) {
                break;
            }
            order.push(p.clone());
            parent = parent_of(p);
        }
    }
    while let Some(node) = pending.pop_front() {
        let children = base.children.get(node).into_iter().flatten()
            .chain(linked_children.get(node).into_iter().flatten());
        for child in children {
            if family.insert(child) {
                order.push(child.clone());
                pending.push_back(child);
            }
        }
    }
    order
}

pub fn run(input: &Value) -> Result<Value, String> {
    let roots_value = input
        .get("roots")
        .ok_or_else(|| "sidebar_family: input.roots is required".to_string())?;
    let root_items = roots_value
        .as_array()
        .ok_or_else(|| "sidebar_family: input.roots must be an array".to_string())?;
    if root_items.len() > MAX_ROOTS {
        return Err(format!("sidebar_family: input.roots exceeds {MAX_ROOTS} entries"));
    }
    let mut roots = Vec::with_capacity(root_items.len());
    for item in root_items {
        match item {
            Value::String(root) => roots.push(root.clone()),
            _ => return Err("sidebar_family: input.roots entries must be strings".to_string()),
        }
    }

    let key = match input.get("key") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
        Some(_) => return Err("sidebar_family: input.key must be a string".to_string()),
    };

    let graph = match input.get("edges") {
        None | Some(Value::Null) => {
            let Some(key) = key.as_deref() else {
                return Err("sidebar_family: input.edges or input.key is required".to_string());
            };
            let Some(graph) = load_graph(key) else {
                return Ok(serde_json::json!({ "cacheMiss": true }));
            };
            graph
        }
        Some(edges) => {
            let edges = parse_edges(edges, "edges")?;
            let graph = Arc::new(build_graph(&edges));
            if let Some(key) = key.as_deref() {
                store_graph(key, Arc::clone(&graph));
            }
            graph
        }
    };

    let linked = match input.get("linked") {
        None | Some(Value::Null) => Vec::new(),
        Some(linked) => parse_edges(linked, "linked")?,
    };

    let ids = family_ids(&roots, &graph, &linked);
    Ok(Value::Array(
        ids.into_iter().map(Value::String).collect(),
    ))
}
