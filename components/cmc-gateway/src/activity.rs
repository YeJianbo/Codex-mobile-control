//! Read one version of the console's tool index. Only aggregates and the
//! most recent skill reads cross the pipe, never the complete call list.
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

#[derive(Clone, Default, Serialize)]
struct Counts {
    reads: u64,
    writes: u64,
    commands: u64,
    other: u64,
}

impl Counts {
    fn add(&mut self, category: &str) {
        match category {
            "read" => self.reads += 1,
            "write" => self.writes += 1,
            "command" => self.commands += 1,
            _ => self.other += 1,
        }
    }
}

#[derive(Serialize)]
struct Tool {
    name: String,
    category: String,
    count: u64,
}

#[derive(Default)]
struct Rank {
    name: String,
    reads: u64,
    last_read: f64,
    sessions: HashSet<usize>,
}

#[derive(Serialize)]
struct Recent {
    name: String,
    time: f64,
    session: String,
}

pub fn run(input: &Value) -> Result<Value, String> {
    read(input).map_err(|e| e.to_string())
}

fn read(input: &Value) -> Result<Value, Box<dyn std::error::Error>> {
    let file = input["file"].as_str().ok_or("missing file")?;
    let source = input["source"].as_str().ok_or("missing source")?;
    let since = input["since"].as_i64().ok_or("missing start")?;
    let until = input["until"].as_i64().ok_or("missing end")?;
    let starts: Vec<i64> = serde_json::from_value(input["starts"].clone())?;
    if starts.first() != Some(&since)
        || starts.len() > 4096
        || starts.windows(2).any(|p| p[0] >= p[1])
    {
        return Err("bad day boundaries".into());
    }
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_millis(250))?;
    db.execute_batch("PRAGMA mmap_size=268435456; PRAGMA cache_size=-32768")?;
    let tx = db.transaction()?;
    let version: i64 = tx
        .query_row(
            "SELECT version FROM activity_state WHERE source=?",
            [source],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0);
    let mut stmt = tx.prepare(
        "SELECT session,id,time,name,category,skills FROM calls
        WHERE source=? AND time>=? AND time<=? ORDER BY time,rowid",
    )?;
    let mut rows = stmt.query((source, since, until))?;
    let mut seen = HashMap::<String, (usize, HashSet<String>)>::new();
    let mut days = vec![None; starts.len()];
    let mut totals = Counts::default();
    let mut calls = 0u64;
    let mut tools = Vec::<Tool>::new();
    let mut tool_ids = HashMap::<String, usize>::new();
    let mut ranks = Vec::<Rank>::new();
    let mut skill_ids = HashMap::<String, usize>::new();
    let mut skill_sessions = HashSet::new();
    let mut reads = 0u64;
    let mut recent = Vec::<Recent>::new();
    let mut day = 0;
    while let Some(row) = rows.next()? {
        let session = row.get_ref(0)?.as_str()?;
        let next = seen.len();
        if !seen.contains_key(session) {
            seen.insert(session.to_owned(), (next, HashSet::new()));
        }
        let (session_id, ids) = seen.get_mut(session).unwrap();
        if !ids.insert(row.get(1)?) {
            continue;
        }
        let at: f64 = row.get(2)?;
        let name = row.get_ref(3)?.as_str()?;
        let category = row.get_ref(4)?.as_str()?;
        while day + 1 < starts.len() && at >= starts[day + 1] as f64 {
            day += 1;
        }
        days[day].get_or_insert_with(Counts::default).add(category);
        totals.add(category);
        calls += 1;
        // Keep first occurrence order: equal-count ranks are stable.
        if let Some(&index) = tool_ids.get(name) {
            tools[index].count += 1;
        } else {
            tool_ids.insert(name.to_owned(), tools.len());
            tools.push(Tool {
                name: name.to_owned(),
                category: category.to_owned(),
                count: 1,
            });
        }
        let skills = row.get_ref(5)?.as_str()?;
        if skills == "[]" || skills.is_empty() {
            continue;
        }
        for skill in serde_json::from_str::<Vec<String>>(skills)? {
            let index = *skill_ids.entry(skill.clone()).or_insert_with(|| {
                ranks.push(Rank {
                    name: skill.clone(),
                    ..Rank::default()
                });
                ranks.len() - 1
            });
            let rank = &mut ranks[index];
            rank.reads += 1;
            rank.last_read = at;
            rank.sessions.insert(*session_id);
            skill_sessions.insert(*session_id);
            reads += 1;
            // Descending time, earlier input first for identical timestamps.
            let pos = recent.partition_point(|r| r.time >= at);
            if pos < 100 {
                recent.insert(
                    pos,
                    Recent {
                        name: skill,
                        time: at,
                        session: session.to_owned(),
                    },
                );
                recent.truncate(100);
            }
        }
    }
    tools.sort_by_key(|t| std::cmp::Reverse(t.count));
    ranks.sort_by_key(|r| std::cmp::Reverse(r.reads));
    let ranking:Vec<_>=ranks.into_iter().map(|r|json!({"name":r.name,"reads":r.reads,"lastRead":r.last_read,"sessions":r.sessions.len()})).collect();
    let mut totals = serde_json::to_value(totals)?;
    totals["toolCalls"] = json!(calls);
    Ok(
        json!({"version":version,"totals":totals,"tools":tools,"days":days,
        "skills":{"totals":{"reads":reads,"skills":ranking.len(),"sessions":skill_sessions.len()},"ranking":ranking,"recent":recent}}),
    )
}
