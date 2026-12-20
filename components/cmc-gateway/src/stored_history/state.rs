use super::*;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct ThreadStamp {
    pub(super) first: i64,
    pub(super) last: i64,
    pub(super) len: usize,
    pub(super) hash: u64,
}

fn payload_hash(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

pub(super) fn thread_stamp(conn: &Connection, table: Table, thread_id: &str) -> Result<ThreadStamp, String> {
    let name = table.name();
    let query = format!(
        "SELECT (SELECT seq FROM {name} WHERE thread_id=?1 ORDER BY seq LIMIT 1), \
         (SELECT seq FROM {name} WHERE thread_id=?1 ORDER BY seq DESC LIMIT 1), \
         (SELECT payload FROM {name} WHERE thread_id=?1 ORDER BY seq DESC LIMIT 1)"
    );
    let (first, last, payload): (Option<i64>, Option<i64>, Option<String>) = conn
        .query_row(&query, params![thread_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .map_err(sql_error)?;
    let Some(last) = last else {
        return Ok(ThreadStamp::default());
    };
    let payload = payload.unwrap_or_default();
    Ok(ThreadStamp {
        first: first.unwrap_or(0),
        last,
        len: payload.len(),
        hash: payload_hash(payload.as_bytes()),
    })
}


#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Table {
    AgentHistory,
    CodexLive,
}

impl Table {
    pub(super) fn name(self) -> &'static str {
        match self {
            Table::AgentHistory => "agent_history",
            Table::CodexLive => "codex_live_events",
        }
    }

    pub(super) fn folded(self) -> bool {
        matches!(self, Table::AgentHistory)
    }
}

pub(super) struct Boundary {
    pub(super) seq: i64,
    pub(super) at: u64,
}

pub(super) struct CachedHistory {
    pub(super) key: String,
    pub(super) events: Vec<Arc<Value>>,
    pub(super) snapshots: HashMap<String, i64>,
    pub(super) bytes: i64,
    pub(super) last_seq: i64,
    pub(super) after_seq: i64,
    pub(super) dirty: bool,
    pub(super) deferred_only: bool,
    pub(super) needs_deferred: bool,
    pub(super) stamp: ThreadStamp,
}

impl CachedHistory {
    pub(super) fn mode_compatible(&self, defer_output: bool) -> bool {
        if defer_output {
            self.deferred_only || !self.needs_deferred
        } else {
            !self.deferred_only
        }
    }
}

#[derive(Clone)]
pub(super) struct Delivery {
    pub(super) key: String,
    pub(super) token: String,
    pub(super) stamp: ThreadStamp,
    pub(super) slice_start: usize,
    pub(super) len: usize,
    pub(super) backend_len: usize,
}

pub(super) struct StoredState {
    pub(super) file: Option<String>,
    pub(super) histories: Vec<CachedHistory>,
    pub(super) total_bytes: i64,
    pub(super) prefixes: Vec<(String, i64)>,
    pub(super) turn_boundaries: Vec<(String, Boundary)>,
    pub(super) delivery: Option<Delivery>,
}

impl StoredState {
    pub(super) fn new() -> Self {
        Self {
            file: None,
            histories: Vec::new(),
            total_bytes: 0,
            prefixes: Vec::new(),
            turn_boundaries: Vec::new(),
            delivery: None,
        }
    }

    pub(super) fn ensure_file(&mut self, file: &str) {
        if self.file.as_deref() != Some(file) {
            self.histories.clear();
            self.total_bytes = 0;
            self.prefixes.clear();
            self.turn_boundaries.clear();
            self.delivery = None;
            self.file = Some(file.to_owned());
        }
    }

    pub(super) fn prefix_get(&self, key: &str) -> Option<i64> {
        self.prefixes
            .iter()
            .find(|(entry, _)| entry == key)
            .map(|(_, value)| *value)
    }

    pub(super) fn prefix_set(&mut self, key: &str, value: i64) {
        if let Some(index) = self.prefixes.iter().position(|(entry, _)| entry == key) {
            self.prefixes.remove(index);
        }
        self.prefixes.push((key.to_owned(), value));
        if self.prefixes.len() > MAX_PREFIXES {
            self.prefixes.remove(0);
        }
    }

    pub(super) fn invalidate(&mut self, key: &str) {
        if let Some(index) = self.histories.iter().position(|entry| entry.key == key) {
            let entry = self.histories.remove(index);
            self.total_bytes -= entry.bytes;
        }
    }

    pub(super) fn mark_dirty(&mut self, key: &str) {
        if let Some(entry) = self.histories.iter_mut().find(|entry| entry.key == key) {
            entry.dirty = true;
        }
    }

    pub(super) fn clear_boundaries(&mut self, table: Table, thread_id: &str) {
        let prefix = format!("{}:{}:", table.name(), thread_id);
        self.turn_boundaries
            .retain(|(key, _)| !key.starts_with(&prefix));
    }

    pub(super) fn page_start(&self, table: Table, thread_id: &str, defer_output: bool) -> Option<i64> {
        let key = format!("{}:{}", table.name(), thread_id);
        self.histories
            .iter()
            .find(|entry| entry.key == key)
            .and_then(|entry| {
                if entry.mode_compatible(defer_output) {
                    Some(entry.after_seq)
                } else {
                    None
                }
            })
    }

    pub(super) fn boundary_get(&self, key: &str) -> Option<(i64, u64)> {
        self.turn_boundaries
            .iter()
            .find(|(entry, _)| entry == key)
            .map(|(_, boundary)| (boundary.seq, boundary.at))
    }

    pub(super) fn boundary_set(&mut self, key: String, seq: i64, at: u64) {
        if let Some((_, boundary)) = self
            .turn_boundaries
            .iter_mut()
            .find(|(entry, _)| entry == &key)
        {
            boundary.seq = seq;
            boundary.at = at;
        } else {
            self.turn_boundaries.push((key, Boundary { seq, at }));
        }
        if self.turn_boundaries.len() > MAX_BOUNDARIES {
            self.turn_boundaries.remove(0);
        }
    }
}

pub(super) static STATE: OnceLock<Mutex<StoredState>> = OnceLock::new();

#[derive(Clone, Copy)]
pub(super) struct StampEntry {
    pub(super) version: i64,
    pub(super) stamp: ThreadStamp,
}

pub(super) struct DbConnection {
    pub(super) file: String,
    pub(super) generation: String,
    pub(super) conn: Connection,
    pub(super) stamps: HashMap<String, StampEntry>,
}

// The mux outlives the Node history pool. Its explicit shutdown drops the
// read handle, cached pages and delivery tokens together.
pub(super) static DB: OnceLock<Mutex<Option<DbConnection>>> = OnceLock::new();
static GENERATION: AtomicU64 = AtomicU64::new(0);

pub(super) fn next_generation() -> String {
    let sequence = GENERATION.fetch_add(1, AtomicOrdering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("{:x}-{:x}-{:x}", std::process::id(), nanos, sequence)
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

