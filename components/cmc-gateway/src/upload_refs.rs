//! Attachment references shared by the reader and cleanup worker.
use rusqlite::types::Type;
use rusqlite::{Connection, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

const DRAFT_REASON: &str = "待发送草稿";
const QUEUE_REASON: &str = "发送队列或编辑中的消息";

#[derive(Serialize, Deserialize)]
pub(super) struct UploadRef {
    pub kind: String,
    pub id: String,
}

pub(super) fn payload_error(err: serde_json::Error) -> Error {
    Error::FromSqlConversionFailure(0, Type::Text, Box::new(err))
}

pub(super) fn parse_payload(payload: &str) -> Result<Vec<UploadRef>> {
    serde_json::from_str(payload).map_err(payload_error)
}

pub fn protections(db: &Connection) -> Result<HashMap<String, String>> {
    let mut result = HashMap::new();
    let mut drafts = db.prepare("SELECT payload FROM upload_drafts")?;
    let rows = drafts.query_map([], |row| row.get::<_, String>(0))?;
    for row in rows {
        for item in parse_payload(&row?)? {
            result.insert(
                format!("{}:{}", item.kind, item.id),
                DRAFT_REASON.to_string(),
            );
        }
    }
    // Extract only the attachment lists so a large followup body stays in SQLite.
    let mut followups = db.prepare(
        "SELECT payload -> '$.images', payload -> '$.files'
         FROM followups
         WHERE json_extract(payload,'$.status') IS NULL
            OR json_extract(payload,'$.status') IN ('queued','sending','failed','editing')
         ORDER BY rowid",
    )?;
    let rows = followups.query_map([], |row| {
        Ok((
            row.get::<_, Option<String>>(0)?,
            row.get::<_, Option<String>>(1)?,
        ))
    })?;
    for row in rows {
        let (images, files) = row?;
        for (kind, raw) in [("image", images), ("file", files)] {
            let Some(raw) = raw else { continue };
            let items: Value = serde_json::from_str(&raw).map_err(payload_error)?;
            let Value::Array(items) = items else {
                continue;
            };
            for item in items {
                let Some(id) = item.get("id") else { continue };
                let key = match id {
                    Value::String(text) if !text.is_empty() => Some(format!("{kind}:{text}")),
                    Value::Number(number) if number.as_f64() != Some(0.0) => {
                        Some(format!("{kind}:{number}"))
                    }
                    Value::Bool(true) => Some(format!("{kind}:true")),
                    _ => None,
                };
                if let Some(key) = key {
                    result.insert(key, QUEUE_REASON.to_string());
                }
            }
        }
    }
    Ok(result)
}

