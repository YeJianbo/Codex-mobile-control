//! Apply ledger notifications in arrival order. A row constraint triggers one
//! isolated pass. Only successful snapshots contribute to ancestor refreshes.

use rusqlite::{
    params, types::Value as SqlValue, Connection, OpenFlags, OptionalExtension, TransactionBehavior,
};
use serde::de::{IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::time::Duration;

#[path = "ledger_family.rs"]
mod ledger_family;

const CURRENT_TOKENS_SQL: &str =
    "SELECT input,cached,output,reasoning,total,updated_at FROM session_usage_tokens WHERE thread_id=?";
const WRITE_TOKENS_SQL: &str = "INSERT INTO session_usage_tokens VALUES(?,?,?,?,?,?,?)
 ON CONFLICT(thread_id) DO UPDATE SET
 input=COALESCE(excluded.input,input),cached=COALESCE(excluded.cached,cached),output=COALESCE(excluded.output,output),reasoning=COALESCE(excluded.reasoning,reasoning),total=COALESCE(excluded.total,total),updated_at=excluded.updated_at
 WHERE NOT EXISTS(SELECT 1 FROM retired_subagents d WHERE d.thread_id=excluded.thread_id)
 AND excluded.updated_at>=updated_at AND (updated_at<>excluded.updated_at OR
 COALESCE(excluded.input,input) IS NOT input OR COALESCE(excluded.cached,cached) IS NOT cached OR COALESCE(excluded.output,output) IS NOT output OR COALESCE(excluded.reasoning,reasoning) IS NOT reasoning OR COALESCE(excluded.total,total) IS NOT total)";
const SYNC_WRITE_TOKENS_SQL: &str = "INSERT INTO session_usage_tokens(thread_id,input,cached,output,reasoning,total,updated_at)
 SELECT json_extract(value,'$[0]'),json_extract(value,'$[1][0]'),json_extract(value,'$[1][1]'),json_extract(value,'$[1][2]'),json_extract(value,'$[1][3]'),json_extract(value,'$[1][4]'),?2
 FROM json_each(?1)
 WHERE json_extract(value,'$[1][0]') IS NOT NULL OR json_extract(value,'$[1][1]') IS NOT NULL OR json_extract(value,'$[1][2]') IS NOT NULL OR json_extract(value,'$[1][3]') IS NOT NULL OR json_extract(value,'$[1][4]') IS NOT NULL
 ON CONFLICT(thread_id) DO UPDATE SET
 input=COALESCE(excluded.input,input),cached=COALESCE(excluded.cached,cached),output=COALESCE(excluded.output,output),reasoning=COALESCE(excluded.reasoning,reasoning),total=COALESCE(excluded.total,total),updated_at=excluded.updated_at
 WHERE NOT EXISTS(SELECT 1 FROM retired_subagents d WHERE d.thread_id=excluded.thread_id)
 AND excluded.updated_at>=updated_at
 AND (updated_at<>excluded.updated_at OR COALESCE(excluded.input,input) IS NOT input OR COALESCE(excluded.cached,cached) IS NOT cached OR COALESCE(excluded.output,output) IS NOT output OR COALESCE(excluded.reasoning,reasoning) IS NOT reasoning OR COALESCE(excluded.total,total) IS NOT total)
 AND NOT (substr(excluded.thread_id,1,6)='zcode-' AND total IS NOT NULL AND (excluded.total IS NULL OR excluded.total<total))";

fn invalid() -> rusqlite::Error {
    rusqlite::Error::InvalidQuery
}

struct TokenUsage {
    values: [Option<f64>; 5],
}

fn empty_token_usage() -> TokenUsage {
    TokenUsage { values: [None; 5] }
}

struct FlexibleNumber(Option<f64>);

impl<'de> Deserialize<'de> for FlexibleNumber {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct NumberVisitor;
        impl<'de> Visitor<'de> for NumberVisitor {
            type Value = FlexibleNumber;
            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON value")
            }
            fn visit_i64<E: serde::de::Error>(self, value: i64) -> Result<Self::Value, E> {
                Ok(FlexibleNumber(if value >= 0 {
                    Some(value as f64)
                } else {
                    None
                }))
            }
            fn visit_u64<E: serde::de::Error>(self, value: u64) -> Result<Self::Value, E> {
                let value = value as f64;
                Ok(FlexibleNumber(if value.is_finite() {
                    Some(value)
                } else {
                    None
                }))
            }
            fn visit_f64<E: serde::de::Error>(self, value: f64) -> Result<Self::Value, E> {
                Ok(FlexibleNumber(if value.is_finite() && value >= 0.0 {
                    Some(value)
                } else {
                    None
                }))
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(FlexibleNumber(None))
            }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(FlexibleNumber(None))
            }
            fn visit_borrowed_str<E: serde::de::Error>(
                self,
                _: &'de str,
            ) -> Result<Self::Value, E> {
                Ok(FlexibleNumber(None))
            }
            fn visit_string<E: serde::de::Error>(self, _: String) -> Result<Self::Value, E> {
                Ok(FlexibleNumber(None))
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(FlexibleNumber(None))
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(FlexibleNumber(None))
            }
            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(FlexibleNumber(None))
            }
        }
        deserializer.deserialize_any(NumberVisitor)
    }
}

impl<'de> Deserialize<'de> for TokenUsage {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        struct UsageVisitor;
        impl<'de> Visitor<'de> for UsageVisitor {
            type Value = TokenUsage;
            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a JSON value")
            }
            fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
            where
                A: MapAccess<'de>,
            {
                let (mut input, mut cached, mut output, mut reasoning, mut total) =
                    (None, None, None, None, None);
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "input" => input = map.next_value::<FlexibleNumber>()?.0,
                        "cached" => cached = map.next_value::<FlexibleNumber>()?.0,
                        "output" => output = map.next_value::<FlexibleNumber>()?.0,
                        "reasoning" => reasoning = map.next_value::<FlexibleNumber>()?.0,
                        "total" => total = map.next_value::<FlexibleNumber>()?.0,
                        _ => {
                            let _: IgnoredAny = map.next_value()?;
                        }
                    }
                }
                if total.is_none() && input.is_some() && output.is_some() {
                    total = Some(input.unwrap_or(0.0) + output.unwrap_or(0.0));
                }
                Ok(TokenUsage {
                    values: [input, cached, output, reasoning, total],
                })
            }
            fn visit_bool<E: serde::de::Error>(self, _: bool) -> Result<Self::Value, E> {
                Ok(empty_token_usage())
            }
            fn visit_i64<E: serde::de::Error>(self, _: i64) -> Result<Self::Value, E> {
                Ok(empty_token_usage())
            }
            fn visit_u64<E: serde::de::Error>(self, _: u64) -> Result<Self::Value, E> {
                Ok(empty_token_usage())
            }
            fn visit_f64<E: serde::de::Error>(self, _: f64) -> Result<Self::Value, E> {
                Ok(empty_token_usage())
            }
            fn visit_str<E: serde::de::Error>(self, _: &str) -> Result<Self::Value, E> {
                Ok(empty_token_usage())
            }
            fn visit_borrowed_str<E: serde::de::Error>(
                self,
                _: &'de str,
            ) -> Result<Self::Value, E> {
                Ok(empty_token_usage())
            }
            fn visit_string<E: serde::de::Error>(self, _: String) -> Result<Self::Value, E> {
                Ok(empty_token_usage())
            }
            fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
                Ok(empty_token_usage())
            }
            fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
            where
                A: SeqAccess<'de>,
            {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(empty_token_usage())
            }
        }
        deserializer.deserialize_any(UsageVisitor)
    }
}

fn parse_tokens(value: SqlValue) -> rusqlite::Result<Option<[Option<f64>; 5]>> {
    match value {
        SqlValue::Null => Ok(None),
        SqlValue::Integer(0) => Ok(None),
        SqlValue::Real(number) if number == 0.0 => Ok(None),
        SqlValue::Text(text) => {
            if text.is_empty() {
                return Ok(None);
            }
            serde_json::from_str::<TokenUsage>(&text)
                .map(|usage| Some(usage.values))
                .map_err(|_| invalid())
        }
        SqlValue::Integer(_) | SqlValue::Real(_) => Ok(Some([None; 5])),
        SqlValue::Blob(_) => Err(invalid()),
    }
}

enum Op {
    Relate {
        thread_id: String,
        parent_id: String,
        name: String,
        agent: String,
    },
    Record {
        thread_id: String,
        values: [Option<f64>; 5],
        updated_at: String,
    },
}

fn read_current_tokens(
    db: &Connection,
    thread_id: &str,
) -> rusqlite::Result<Option<([Option<f64>; 5], Option<String>)>> {
    db.query_row(CURRENT_TOKENS_SQL, params![thread_id], |row| {
        Ok((
            [
                row.get::<_, Option<f64>>(0)?,
                row.get::<_, Option<f64>>(1)?,
                row.get::<_, Option<f64>>(2)?,
                row.get::<_, Option<f64>>(3)?,
                row.get::<_, Option<f64>>(4)?,
            ],
            row.get::<_, Option<String>>(5)?,
        ))
    })
    .optional()
}

fn record_unchanged(
    values: &[Option<f64>; 5],
    updated_at: Option<&str>,
    current: Option<([Option<f64>; 5], Option<String>)>,
) -> bool {
    if values.iter().all(|value| value.is_none()) {
        return true;
    }
    let Some((stored_values, stored_at)) = current else {
        return false;
    };
    let updated = updated_at.filter(|value| !value.is_empty());
    let stored = stored_at.as_deref().filter(|value| !value.is_empty());
    if let (Some(updated), Some(stored)) = (updated, stored) {
        if updated < stored {
            return true;
        }
    }
    if updated.is_some() && updated != stored_at.as_deref() {
        return false;
    }
    values
        .iter()
        .zip(stored_values.iter())
        .all(|(value, stored)| value.is_none() || value == stored)
}

fn parse_combine_counts(value: Option<&Value>) -> rusqlite::Result<Option<[Option<f64>; 5]>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(items)) if items.len() == 5 => {
            let mut values = [None; 5];
            for (slot, item) in values.iter_mut().zip(items.iter()) {
                *slot = match item {
                    Value::Null => None,
                    other => {
                        let Some(number) = other.as_f64() else {
                            return Err(invalid());
                        };
                        if !number.is_finite() || number < 0.0 {
                            return Err(invalid());
                        }
                        Some(number)
                    }
                };
            }
            Ok(Some(values))
        }
        _ => Err(invalid()),
    }
}

fn unchanged(
    values: &[Option<f64>; 5],
    updated_at: &str,
    current: Option<([Option<f64>; 5], Option<String>)>,
) -> bool {
    if values.iter().all(|value| value.is_none()) {
        return true;
    }
    let Some((stored_values, stored_at)) = current else {
        return false;
    };
    if stored_at
        .as_deref()
        .is_some_and(|stored| updated_at < stored)
    {
        return true;
    }
    Some(updated_at) == stored_at.as_deref()
        && values
            .iter()
            .zip(stored_values.iter())
            .all(|(value, stored)| value.is_none() || value == stored)
}

type SavedTokens = Option<([Option<f64>; 5], Option<String>)>;

fn current_tokens_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<SavedTokens> {
    Ok(Some((
        [
            row.get::<_, Option<f64>>(0)?,
            row.get::<_, Option<f64>>(1)?,
            row.get::<_, Option<f64>>(2)?,
            row.get::<_, Option<f64>>(3)?,
            row.get::<_, Option<f64>>(4)?,
        ],
        row.get::<_, Option<String>>(5)?,
    )))
}

fn reconcile_prescan(
    tx: &Connection,
    ops: &[Op],
) -> rusqlite::Result<(HashSet<String>, HashMap<String, SavedTokens>, HashSet<String>)> {
    let mut missing: HashSet<String> = HashSet::new();
    let mut saved: HashMap<String, SavedTokens> = HashMap::new();
    let mut retired: HashSet<String> = HashSet::new();
    {
        let mut relation =
            tx.prepare("SELECT 1 FROM session_usage_relations WHERE thread_id=?")?;
        let mut current = tx.prepare(CURRENT_TOKENS_SQL)?;
        let mut retired_stmt =
            tx.prepare("SELECT 1 FROM retired_subagents WHERE thread_id=?")?;
        for op in ops {
            match op {
                Op::Relate { thread_id, .. } => {
                    let exists: Option<()> =
                        relation.query_row(params![thread_id], |_| Ok(())).optional()?;
                    if exists.is_none() {
                        missing.insert(thread_id.clone());
                    }
                }
                Op::Record { thread_id, .. } => {
                    if !saved.contains_key(thread_id) {
                        let row = current
                            .query_row(params![thread_id], current_tokens_row)
                            .optional()?
                            .flatten();
                        saved.insert(thread_id.clone(), row);
                        let is_retired: Option<()> = retired_stmt
                            .query_row(params![thread_id], |_| Ok(()))
                            .optional()?;
                        if is_retired.is_some() {
                            retired.insert(thread_id.clone());
                        }
                    }
                }
            }
        }
    }
    Ok((missing, saved, retired))
}

fn reconcile_record_applies(
    op: &Op,
    saved: &HashMap<String, SavedTokens>,
    retired: &HashSet<String>,
) -> bool {
    let Op::Record {
        thread_id,
        values,
        updated_at,
    } = op
    else {
        return false;
    };
    // A retired id is excluded whole: the insert half of WRITE_TOKENS_SQL
    // is not guarded by its ON CONFLICT NOT EXISTS clause, so only this
    // gate stops a tokens row being created for a retired thread.
    if retired.contains(thread_id) {
        return false;
    }
    let current = saved.get(thread_id).cloned().unwrap_or(None);
    let time_applies = match &current {
        Some((_, Some(saved_at))) => updated_at.as_str() > saved_at.as_str(),
        _ => true,
    };
    time_applies && !unchanged(values, updated_at, current)
}

fn batch_ancestors(
    tx: &Connection,
    ancestors_for: &[String],
    include_ancestors: bool,
) -> rusqlite::Result<Map<String, Value>> {
    let mut ancestors = Map::new();
    if include_ancestors {
        let mut ancestors_stmt = tx.prepare(
            "WITH RECURSIVE parents(id) AS(
               SELECT parent_id FROM session_usage_relations WHERE thread_id=?
               UNION SELECT r.parent_id FROM session_usage_relations r JOIN parents p ON r.thread_id=p.id)
             SELECT id FROM parents WHERE id<>?",
        )?;
        for thread_id in ancestors_for {
            let mut rows = ancestors_stmt.query(params![thread_id, thread_id])?;
            let mut parents = Vec::new();
            while let Some(row) = rows.next()? {
                parents.push(row.get::<_, String>(0)?);
            }
            ancestors.insert(thread_id.clone(), json!(parents));
        }
    }
    Ok(ancestors)
}

fn execute_op(
    op: &Op,
    current_relation: &mut rusqlite::Statement<'_>,
    insert_relation: &mut rusqlite::Statement<'_>,
    current_tokens: &mut rusqlite::Statement<'_>,
    insert_tokens: &mut rusqlite::Statement<'_>,
    reconcile_mode: bool,
    reconcile_missing: &HashSet<String>,
    reconcile_saved: &HashMap<String, SavedTokens>,
    reconcile_retired: &HashSet<String>,
) -> rusqlite::Result<()> {
    match op {
        Op::Relate {
            thread_id,
            parent_id,
            name,
            agent,
        } => {
            if reconcile_mode && !reconcile_missing.contains(thread_id) {
                return Ok(());
            }
            let existing = current_relation
                .query_row(params![thread_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                })
                .optional()?;
            if let Some((parent, existing_name, existing_agent)) = existing {
                if parent != *parent_id || (existing_name == *name && existing_agent == *agent) {
                    return Ok(());
                }
            }
            insert_relation.execute(params![thread_id, parent_id, name, agent])?;
            Ok(())
        }
        Op::Record {
            thread_id,
            values,
            updated_at,
        } => {
            if reconcile_mode {
                if reconcile_retired.contains(thread_id) {
                    return Ok(());
                }
                let applies = match reconcile_saved.get(thread_id) {
                    Some(Some((_, Some(saved_at)))) => updated_at.as_str() > saved_at.as_str(),
                    _ => true,
                };
                if !applies {
                    return Ok(());
                }
            }
            let current = current_tokens
                .query_row(params![thread_id], current_tokens_row)
                .optional()?
                .flatten();
            if unchanged(values, updated_at, current) {
                return Ok(());
            }
            insert_tokens.execute(params![
                thread_id, values[0], values[1], values[2], values[3], values[4], updated_at
            ])?;
            Ok(())
        }
    }
}

enum BatchTx {
    Committed(Map<String, Value>, usize),
    Constraint,
}

fn run_transaction(
    db: &mut Connection,
    ops: &[Op],
    include_ancestors: bool,
    reconcile_mode: bool,
    isolate: bool,
) -> rusqlite::Result<BatchTx> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut failed = 0usize;
    let mut succeeded: Vec<String> = Vec::new();
    let mut seen_success: HashSet<String> = HashSet::new();
    let constraint_hit = {
        let mut current_relation = tx.prepare(
            "SELECT parent_id,name,agent FROM session_usage_relations WHERE thread_id=?",
        )?;
        let mut insert_relation = tx.prepare(
            "INSERT INTO session_usage_relations VALUES(?,?,?,?)
             ON CONFLICT(thread_id) DO UPDATE SET name=excluded.name,agent=excluded.agent
             WHERE parent_id=excluded.parent_id AND (name<>excluded.name OR agent<>excluded.agent)",
        )?;
        let mut current_tokens = tx.prepare(CURRENT_TOKENS_SQL)?;
        let mut insert_tokens = tx.prepare(WRITE_TOKENS_SQL)?;
        let (reconcile_missing, reconcile_saved, reconcile_retired) = if reconcile_mode {
            reconcile_prescan(&tx, ops)?
        } else {
            (HashSet::new(), HashMap::new(), HashSet::new())
        };
        let mut bad = false;
        for op in ops {
            if isolate {
                tx.execute_batch("SAVEPOINT op_sp")?;
            }
            match execute_op(
                op,
                &mut current_relation,
                &mut insert_relation,
                &mut current_tokens,
                &mut insert_tokens,
                reconcile_mode,
                &reconcile_missing,
                &reconcile_saved,
                &reconcile_retired,
            ) {
                Ok(()) => {
                    if isolate {
                        tx.execute_batch("RELEASE op_sp")?;
                    }
                    // Ancestor notification follows actually successful
                    // records only (never relates, never failed ops).
                    if let Op::Record { thread_id, .. } = op {
                        if seen_success.insert(thread_id.clone()) {
                            succeeded.push(thread_id.clone());
                        }
                    }
                }
                Err(error)
                    if error.sqlite_error_code()
                        == Some(rusqlite::ErrorCode::ConstraintViolation) =>
                {
                    // RAISE(ROLLBACK) ends the whole transaction despite
                    // any savepoint: nothing further may be
                    // auto-committed, so the batch fails explicitly. This
                    // check runs on the first constraint too, before any
                    // isolation retry is considered.
                    if tx.is_autocommit() {
                        return Err(error);
                    }
                    if isolate {
                        tx.execute_batch("ROLLBACK TO op_sp; RELEASE op_sp")?;
                        failed += 1;
                    } else {
                        bad = true;
                        break;
                    }
                }
                Err(error) => return Err(error),
            }
        }
        bad
    };
    match constraint_hit {
        // Dropping tx here rolls the whole first transaction back.
        true => Ok(BatchTx::Constraint),
        false => {
            let ancestors = batch_ancestors(&tx, &succeeded, include_ancestors)?;
            tx.commit()?;
            Ok(BatchTx::Committed(ancestors, failed))
        }
    }
}

fn execute_batch(
    db: &mut Connection,
    ops: &[Op],
    include_ancestors: bool,
    reconcile_mode: bool,
) -> rusqlite::Result<Value> {
    if reconcile_mode {
        // Already-landed batches reconcile read-only, like the deferred
        // JS transaction they replace: a deferred snapshot decides
        // whether anything is actually missing before a write lock is
        // taken, so a fully landed batch never contends for it.
        let read_tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let (missing, saved, retired) = reconcile_prescan(&read_tx, ops)?;
        let needs_write = !missing.is_empty()
            || ops
                .iter()
                .any(|op| reconcile_record_applies(op, &saved, &retired));
        if !needs_write {
            // Nothing is missing, so every record in the batch landed in
            // an earlier attempt: all of them are successful records for
            // ancestor purposes (relates never contribute).
            let mut seen: HashSet<String> = HashSet::new();
            let mut succeeded: Vec<String> = Vec::new();
            for op in ops {
                if let Op::Record { thread_id, .. } = op {
                    if seen.insert(thread_id.clone()) {
                        succeeded.push(thread_id.clone());
                    }
                }
            }
            let ancestors = batch_ancestors(&read_tx, &succeeded, include_ancestors)?;
            read_tx.commit()?;
            return Ok(if include_ancestors {
                json!({"status": "ok", "ancestors": ancestors})
            } else {
                json!({"status": "ok"})
            });
        }
    }
    // A lone record that needs no ancestors first answers read-only:
    // an identical or older snapshot (including one with no valid
    // counts at all) must not take the writer lock merely to be
    // skipped — an external writer may be holding it for a long time.
    // Anything that does need writing falls through to the transaction
    // below, which re-checks unchanged under the write lock.
    if !reconcile_mode && !include_ancestors && ops.len() == 1 {
        if let Op::Record {
            thread_id,
            values,
            updated_at,
        } = &ops[0]
        {
            let read_tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
            let current = read_current_tokens(&read_tx, thread_id)?;
            read_tx.commit()?;
            if unchanged(values, updated_at, current) {
                return Ok(json!({"status": "ok"}));
            }
        }
    }
    // The normal path is a single transaction with no per-op overhead.
    // A constraint failure is per-op poison (e.g. a trigger aborting one
    // row): that transaction rolls back whole (unless it already vanished
    // via RAISE(ROLLBACK), which run_transaction rejects outright), then
    // exactly one more transaction re-runs every op behind a savepoint
    // each, so bad rows roll back to their own savepoint while the
    // survivors still commit together. Only the failure count crosses
    // back; ancestor lists are built from records that actually landed.
    let (ancestors, failed) =
        match run_transaction(db, ops, include_ancestors, reconcile_mode, false)? {
            BatchTx::Committed(ancestors, failed) => (ancestors, failed),
            BatchTx::Constraint => match run_transaction(db, ops, include_ancestors, reconcile_mode, true)? {
                BatchTx::Committed(ancestors, failed) => (ancestors, failed),
                BatchTx::Constraint => return Err(invalid()),
            },
        };
    Ok(if failed == 0 {
        if include_ancestors {
            json!({"status": "ok", "ancestors": ancestors})
        } else {
            json!({"status": "ok"})
        }
    } else if include_ancestors {
        json!({"status": "constraint", "failed": failed, "ancestors": ancestors})
    } else {
        json!({"status": "constraint", "failed": failed})
    })
}

pub fn write(input: Value) -> rusqlite::Result<Value> {
    let file = input
        .get("file")
        .and_then(Value::as_str)
        .filter(|file| !file.is_empty())
        .ok_or_else(invalid)?;
    if let Some(sync) = input.get("sync") {
        return sync_delegated(file, sync);
    }
    if let Some(combine) = input.get("combine") {
        return combine_session(file, combine);
    }
    // Reconcile replays carry their ops under the independent nested
    // `reconcile` field with no top-level `ops`: an older writer rejects
    // that shape instead of mistaking it for a normal replay batch.
    let (rows, reconcile_mode, include_ancestors) = if let Some(reconcile) = input.get("reconcile") {
        let include_ancestors = match reconcile.get("includeAncestors") {
            None | Some(Value::Null) => true,
            Some(Value::Bool(value)) => *value,
            _ => return Err(invalid()),
        };
        (
            reconcile
                .get("ops")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?,
            true,
            include_ancestors,
        )
    } else {
        let include_ancestors = match input.get("includeAncestors") {
            None | Some(Value::Null) => true,
            Some(Value::Bool(value)) => *value,
            _ => return Err(invalid()),
        };
        (
            input
                .get("ops")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?,
            false,
            include_ancestors,
        )
    };
    let mut ops: Vec<Op> = Vec::with_capacity(rows.len());
    for row in rows {
        match row.get("kind").and_then(Value::as_str) {
            Some("relate") => {
                let thread_id = match row.get("threadId").and_then(Value::as_str) {
                    Some(value) if !value.is_empty() => value.to_string(),
                    _ => continue,
                };
                let parent_id = match row.get("parentId").and_then(Value::as_str) {
                    Some(value) if !value.is_empty() && value != thread_id => value.to_string(),
                    _ => continue,
                };
                let agent = match row.get("agent").and_then(Value::as_str) {
                    Some(value) => value.to_string(),
                    _ => continue,
                };
                let name = match row.get("name").and_then(Value::as_str) {
                    Some(value) if !value.is_empty() => value.to_string(),
                    _ => "子代理".to_string(),
                };
                ops.push(Op::Relate {
                    thread_id,
                    parent_id,
                    name,
                    agent,
                });
            }
            Some("record") => {
                let thread_id = match row.get("threadId").and_then(Value::as_str) {
                    Some(value) if !value.is_empty() => value.to_string(),
                    _ => continue,
                };
                let updated_at = match row.get("updatedAt").and_then(Value::as_str) {
                    Some(value) if !value.is_empty() => value.to_string(),
                    _ => continue,
                };
                let counts = row.get("counts");
                let number = |key: &str| counts.and_then(|c| c.get(key)).and_then(Value::as_f64);
                let values = [
                    number("input"),
                    number("cached"),
                    number("output"),
                    number("reasoning"),
                    number("total"),
                ];
                ops.push(Op::Record {
                    thread_id,
                    values,
                    updated_at,
                });
            }
            _ => continue,
        }
    }
    if ops.is_empty() {
        return Ok(if include_ancestors {
            json!({"status": "ok", "ancestors": {}})
        } else {
            json!({"status": "ok"})
        });
    }

    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    // Busy is a first-class outcome: the whole transaction rolled back
    // and nothing was committed, distinct from a constraint rescue
    // (handled inside execute_batch) and from any other failure.
    match execute_batch(&mut db, &ops, include_ancestors, reconcile_mode) {
        Ok(value) => Ok(value),
        Err(error)
            if matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            ) =>
        {
            Ok(json!({"status": "busy"}))
        }
        Err(error) => Err(error),
    }
}

fn combine_session(file: &str, combine: &Value) -> rusqlite::Result<Value> {
    let thread_id = combine
        .get("threadId")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(invalid)?;
    let counts = parse_combine_counts(combine.get("counts"))?;
    let updated_at = match combine.get("updatedAt") {
        None | Some(Value::Null) => None,
        Some(Value::String(value)) => Some(value.as_str()),
        _ => return Err(invalid()),
    };
    let fallback_updated_at = combine
        .get("fallbackUpdatedAt")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(invalid)?;
    let include_family = match combine.get("includeFamily") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(value)) => *value,
        _ => return Err(invalid()),
    };
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    if let Some(values) = counts {
        if values.iter().any(|value| value.is_some()) {
            let current = read_current_tokens(&db, thread_id)?;
            if !record_unchanged(&values, updated_at, current) {
                let write_at = updated_at
                    .filter(|value| !value.is_empty())
                    .unwrap_or(fallback_updated_at);
                db.execute(
                    WRITE_TOKENS_SQL,
                    params![
                        thread_id, values[0], values[1], values[2], values[3], values[4], write_at
                    ],
                )?;
            }
        }
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Deferred)?;
    let revision = ledger_family::change_revision(&tx)?;
    let saved = ledger_family::saved_row(&tx, thread_id)?;
    let family = if include_family {
        Some(ledger_family::family_state(&tx, thread_id)?)
    } else {
        None
    };
    drop(tx);
    Ok(json!({
        "status": "ok",
        "combine": {
            "saved": saved,
            "family": family,
            "revision": revision,
        }
    }))
}

fn sync_delegated(file: &str, sync: &Value) -> rusqlite::Result<Value> {
    let ids_owned = match sync.get("ids") {
        Some(Value::String(_)) => None,
        Some(Value::Array(ids)) => Some(serde_json::to_string(ids).map_err(|_| invalid())?),
        _ => return Err(invalid()),
    };
    let ids_json = match sync.get("ids") {
        Some(Value::String(ids)) => ids.as_str(),
        _ => ids_owned.as_deref().ok_or_else(invalid)?,
    };
    let updated_at = sync
        .get("updatedAt")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(invalid)?;
    let expected_revision = match sync.get("expectedRevision") {
        None | Some(Value::Null) => None,
        Some(value) => Some(value.as_i64().ok_or_else(invalid)?),
    };
    let mut db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::from_millis(1500))?;
    let mut changes: Vec<(String, [Option<f64>; 5])> = Vec::new();
    let mut parents_complete = true;
    {
        let mut stmt = db.prepare(
            "SELECT a.id,json_extract(a.payload,'$.tokens') AS tokens,
                    t.input,t.cached,t.output,t.reasoning,t.total,r.parent_id
             FROM json_each(?1) ids JOIN agent_sessions a ON a.id=ids.value
             LEFT JOIN session_usage_tokens t ON t.thread_id=a.id
             LEFT JOIN session_usage_relations r ON r.thread_id=a.id
             WHERE NOT EXISTS(SELECT 1 FROM retired_subagents d WHERE d.thread_id=a.id)",
        )?;
        let mut rows = stmt.query(params![ids_json])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let tokens: SqlValue = row.get(1)?;
            let current = [
                row.get::<_, Option<f64>>(2)?,
                row.get::<_, Option<f64>>(3)?,
                row.get::<_, Option<f64>>(4)?,
                row.get::<_, Option<f64>>(5)?,
                row.get::<_, Option<f64>>(6)?,
            ];
            let parent: SqlValue = row.get(7)?;
            parents_complete &= !matches!(parent, SqlValue::Null);
            let Some(counts) = parse_tokens(tokens)? else {
                continue;
            };
            if id.starts_with("zcode-") {
                if let Some(stored_total) = current[4] {
                    if counts[4].map_or(true, |total| total < stored_total) {
                        continue;
                    }
                }
            }
            if (0..5).any(|index| counts[index].is_some() && counts[index] != current[index]) {
                changes.push((id, counts));
            }
        }
    }
    if changes.is_empty() {
        return Ok(json!({
            "status": "ok",
            "sync": {"changed": 0, "committedRevision": null, "parentsComplete": parents_complete}
        }));
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let unchanged_revision = match expected_revision {
        Some(revision) => {
            let current: i64 = tx.query_row(
                "SELECT COALESCE(MAX(seq),0) FROM session_usage_changes",
                [],
                |row| row.get(0),
            )?;
            current == revision
        }
        None => false,
    };
    let changes_json = serde_json::to_string(&changes).map_err(|_| invalid())?;
    let written = tx.execute(SYNC_WRITE_TOKENS_SQL, params![changes_json, updated_at])?;
    let committed_revision = if unchanged_revision && written == changes.len() {
        expected_revision.map(|revision| revision + written as i64)
    } else {
        None
    };
    tx.commit()?;
    Ok(json!({
        "status": "ok",
        "sync": {
            "changed": changes.len(),
            "committedRevision": committed_revision,
            "parentsComplete": parents_complete,
        }
    }))
}
