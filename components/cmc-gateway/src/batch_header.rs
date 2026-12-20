//! Batch header read-back for the Rust gateway.
//! Mirrors crossHarnessTasks.ts batchSnapshot / batchReceiptView / batchWaitPlan.
//! Read-only: never writes, and only the full mode reads receiptPayload members.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

struct Header {
    batch_id: String,
    parent_id: String,
    wake_on: String,
    delivery: String,
    created_at: String,
    receipt_id: Option<String>,
    has_receipt: bool,
    receipt_version_raw: Option<String>,
    receipt_version: Option<String>,
    receipt_state: Option<String>,
    receipt_valid: bool,
    receipt_created_at: Option<String>,
    receipt_notified_at: Option<String>,
    receipt_acked_at: Option<String>,
}

pub fn read(
    db: &Connection,
    batch_id: &str,
    parent_id: &str,
    plan: bool,
    known_version: Option<&str>,
) -> Result<Option<Value>, String> {
    // Only header columns and SQLite-side JSON projections leave this query;
    // receiptPayload itself never enters Rust here.
    let header_sql = "
        SELECT id,parentId,wakeOn,delivery,createdAt,receiptId,
          receiptId IS NOT NULL AND receiptId<>'' AND receiptPayload IS NOT NULL AND receiptPayload<>'' AS has_receipt,
          receiptVersion,
          COALESCE(receiptVersion,CASE WHEN json_valid(receiptPayload)
            THEN CAST(json_extract(receiptPayload,'$.version') AS TEXT) END,''),
          CASE WHEN json_valid(receiptPayload)
            THEN CAST(json_extract(receiptPayload,'$.state') AS TEXT) ELSE 'unknown' END,
          COALESCE(json_valid(receiptPayload),0),receiptCreatedAt,receiptNotifiedAt,receiptAckedAt
        FROM batches WHERE id=?1 AND parentId=?2";
    let header = db
        .prepare(header_sql)
        .map_err(|error| error.to_string())?
        .query_row(params![batch_id, parent_id], |row| {
            Ok(Header {
                batch_id: row.get(0)?,
                parent_id: row.get(1)?,
                wake_on: row.get(2)?,
                delivery: row.get(3)?,
                created_at: row.get(4)?,
                receipt_id: row.get(5)?,
                has_receipt: row.get::<_, i64>(6)? != 0,
                receipt_version_raw: row.get(7)?,
                receipt_version: row.get(8)?,
                receipt_state: row.get(9)?,
                receipt_valid: row.get::<_, i64>(10)? != 0,
                receipt_created_at: row.get(11)?,
                receipt_notified_at: row.get(12)?,
                receipt_acked_at: row.get(13)?,
            })
        })
        .optional()
        .map_err(|error| error.to_string())?;
    let Some(header) = header else {
        return Ok(None);
    };

    let projected_version = header.receipt_version.as_deref().unwrap_or("");
    let mode = if plan {
        "plan"
    } else if header.has_receipt
        && matches!(known_version, Some(version) if !version.is_empty() && version == projected_version)
    {
        "unchanged"
    } else {
        "full"
    };

    let receipt = if header.has_receipt {
        // TS batchReceiptView treats missing/corrupt payloads as a legacy view:
        // corrupt payloads have state "unknown", no notifiedAt/ackedAt and no
        // members; only full mode reads the raw member texts.
        let (version, state, members, omit_stamps) = if mode == "full" {
            let payload = db
                .query_row(
                    "SELECT receiptPayload FROM batches WHERE id=?1 AND parentId=?2",
                    params![header.batch_id, header.parent_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
                .map_err(|error| error.to_string())?;
            let Some(raw) = payload else {
                return Ok(None);
            };
            match raw
                .as_deref()
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
            {
                Some(payload) => {
                    let version = header
                        .receipt_version_raw
                        .clone()
                        .or_else(|| {
                            payload
                                .get("version")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        })
                        .unwrap_or_default();
                    let state = payload
                        .get("state")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let members = match payload.get("members") {
                        Some(Value::Array(items)) => Value::Array(items.clone()),
                        _ => json!([]),
                    };
                    (version, state, members, false)
                }
                None => (
                    header.receipt_version_raw.clone().unwrap_or_default(),
                    "unknown".to_string(),
                    json!([]),
                    true,
                ),
            }
        } else {
            (
                projected_version.to_string(),
                header
                    .receipt_state
                    .clone()
                    .unwrap_or_else(|| "unknown".to_string()),
                json!([]),
                !header.receipt_valid,
            )
        };

        let mut receipt = Map::new();
        receipt.insert(
            "receiptId".to_string(),
            Value::String(header.receipt_id.clone().unwrap_or_default()),
        );
        receipt.insert("version".to_string(), Value::String(version));
        receipt.insert("state".to_string(), Value::String(state));
        receipt.insert(
            "createdAt".to_string(),
            header
                .receipt_created_at
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null),
        );
        if !omit_stamps {
            if let Some(notified_at) = header
                .receipt_notified_at
                .as_ref()
                .filter(|value| !value.is_empty())
            {
                receipt.insert("notifiedAt".to_string(), Value::String(notified_at.clone()));
            }
            if let Some(acked_at) = header
                .receipt_acked_at
                .as_ref()
                .filter(|value| !value.is_empty())
            {
                receipt.insert("ackedAt".to_string(), Value::String(acked_at.clone()));
            }
        }
        receipt.insert("members".to_string(), members);
        Some(Value::Object(receipt))
    } else {
        None
    };

    let mut out = Map::new();
    out.insert("batchId".to_string(), Value::String(header.batch_id));
    out.insert("parentId".to_string(), Value::String(header.parent_id));
    out.insert("wakeOn".to_string(), Value::String(header.wake_on));
    out.insert("delivery".to_string(), Value::String(header.delivery));
    out.insert("createdAt".to_string(), Value::String(header.created_at));
    out.insert("mode".to_string(), Value::String(mode.to_string()));
    if let Some(receipt) = receipt {
        out.insert("receipt".to_string(), receipt);
    }
    Ok(Some(Value::Object(out)))
}
