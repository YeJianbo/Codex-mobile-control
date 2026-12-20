use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{collections::HashSet, fs, path::Path, time::Duration};

fn open(path: &Path) -> Result<Connection, String> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    db.busy_timeout(Duration::from_millis(30))
        .map_err(|e| e.to_string())?;
    Ok(db)
}

// On resume, a rollout filename may carry both the original and resumed IDs.
// Only materialize related paths; never read thread titles or transcript bodies.
fn related(home: &Path, id: &str) -> Result<HashSet<String>, String> {
    let path = fs::read_dir(home)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let version = name
                .to_str()?
                .strip_prefix("state_")?
                .strip_suffix(".sqlite")?
                .parse::<u32>()
                .ok()?;
            Some((version, entry.path()))
        })
        .max_by_key(|v| v.0)
        .ok_or("state")?
        .1;
    let db = open(&path)?;
    let mut ids = HashSet::from([id.to_owned()]);
    let mut pending = vec![id.to_owned()];
    let mut query = db
        .prepare("SELECT id, rollout_path FROM threads WHERE instr(rollout_path,?1)>0")
        .map_err(|e| e.to_string())?;
    while let Some(next) = pending.pop() {
        let mut rows = query.query([next.as_str()]).map_err(|e| e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let owner: String = row.get(0).map_err(|e| e.to_string())?;
            let path: String = row.get(1).map_err(|e| e.to_string())?;
            let name = path.rsplit(['/', '\\']).next().unwrap_or_default();
            let parts: Vec<_> = name
                .as_bytes()
                .windows(36)
                .filter(|s| {
                    s.iter().enumerate().all(|(i, &b)| {
                        if matches!(i, 8 | 13 | 18 | 23) {
                            b == b'-'
                        } else {
                            b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
                        }
                    })
                })
                .filter_map(|s| std::str::from_utf8(s).ok())
                .collect();
            if !parts.contains(&owner.as_str()) || !parts.contains(&next.as_str()) {
                continue;
            }
            for part in parts {
                if ids.insert(part.to_owned()) {
                    pending.push(part.to_owned());
                }
            }
        }
    }
    Ok(ids)
}

pub fn run(input: &Value) -> Result<Value, String> {
    let home = Path::new(input["home"].as_str().ok_or("home")?);
    let id = input["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("sessionId")?;
    let ids = related(home, id)?;
    let db = open(&home.join("codexmate/local-console/native-speed.sqlite"))?;
    let sql = "SELECT COUNT(*),SUM(tokens),SUM(end_ms-start_ms),MAX(end_ms)
        FROM items WHERE session IN (SELECT value FROM json_each(?1)) AND reason IS NULL
        AND tokens>0 AND (end_ms-start_ms)>=1000 AND COALESCE(phase,'')<>'reasoning'";
    db.query_row(sql,[json!(ids).to_string()],|row|{
        let samples:i64=row.get(0)?;
        if samples==0{return Ok(Value::Null);}
        let tokens:i64=row.get(1)?;
        let duration:i64=row.get(2)?;
        let updated:i64=row.get(3)?;
        Ok(json!({"samples":samples,"outputTokens":tokens,"durationMs":duration,"updatedAt":updated,
            "averageTPS":tokens as f64 / duration as f64 * 1000.0,"estimated":true}))
    }).map_err(|e|e.to_string())
}
