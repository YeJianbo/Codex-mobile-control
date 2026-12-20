//! Approval writes use a single transaction for a decision and its conflict snapshot.
use super::invalid;
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};

fn req_str<'a>(row: &'a Value, field: &str) -> rusqlite::Result<&'a str> {
    row.get(field).and_then(Value::as_str).ok_or_else(invalid)
}

fn opt_str<'a>(row: &'a Value, field: &str) -> rusqlite::Result<Option<&'a str>> {
    match row.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.as_str())),
        Some(_) => Err(invalid()),
    }
}

pub(super) fn apply(tx: &Transaction<'_>, action: &str, input: &Value) -> rusqlite::Result<Value> {
    match action {
        "saveApprovals" => {
            let commands = input["commands"].as_array().ok_or_else(invalid)?;
            let mut insert = tx.prepare("INSERT INTO approvals(id,rpc_id,method,thread_id,turn_id,item_id,approval_id,approval_type,title,detail,status,created_at,resolved_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) \
                     ON CONFLICT(id) DO UPDATE SET rpc_id=excluded.rpc_id,method=excluded.method,thread_id=excluded.thread_id,turn_id=excluded.turn_id,item_id=excluded.item_id,approval_id=excluded.approval_id,approval_type=excluded.approval_type,title=excluded.title,detail=excluded.detail,status=excluded.status,created_at=excluded.created_at,resolved_at=excluded.resolved_at")?;
            for row in commands {
                if req_str(row, "status")? != "pending" {
                    return Err(invalid());
                }
                let rpc_id = serde_json::to_string(row.get("rpcId").ok_or_else(invalid)?)
                    .map_err(|_| invalid())?;
                insert.execute(params![
                    req_str(row, "id")?,
                    rpc_id,
                    req_str(row, "method")?,
                    req_str(row, "threadId")?,
                    opt_str(row, "turnId")?,
                    opt_str(row, "itemId")?,
                    opt_str(row, "approvalId")?,
                    req_str(row, "approvalType")?,
                    req_str(row, "title")?,
                    opt_str(row, "detail")?,
                    req_str(row, "status")?,
                    req_str(row, "createdAt")?,
                    opt_str(row, "resolvedAt")?,
                ])?;
            }
            Ok(json!({"status":"ok"}))
        }
        "transitionApprovals" => {
            // Whole batch in one transaction: any error rolls back every
            // row. The CAS also binds thread/rpc identity so a same-ms id
            // reuse cannot be settled by a decision captured for the old
            // request; a miss reads the authoritative row in this tx.
            let commands = input["commands"].as_array().ok_or_else(invalid)?;
            let mut results = Vec::with_capacity(commands.len());
            let mut update=tx.prepare("UPDATE approvals SET status=?1,resolved_at=?2 WHERE id=?3 AND created_at=?4 AND status='pending' AND thread_id=?5 AND rpc_id=?6")?;
            let mut lookup=tx.prepare("SELECT id,rpc_id,method,thread_id,turn_id,item_id,approval_id,approval_type,title,detail,status,created_at,resolved_at FROM approvals WHERE id=?1")?;
            for row in commands {
                let rpc_id = serde_json::to_string(row.get("rpcId").ok_or_else(invalid)?)
                    .map_err(|_| invalid())?;
                if !matches!(req_str(row, "status")?, "accepted" | "declined" | "expired") {
                    return Err(invalid());
                }
                let changed = update.execute(params![
                    req_str(row, "status")?,
                    opt_str(row, "resolvedAt")?,
                    req_str(row, "id")?,
                    req_str(row, "createdAt")?,
                    req_str(row, "threadId")?,
                    rpc_id,
                ])? > 0;
                let authoritative = if changed {
                    Value::Null
                } else {
                    lookup
                        .query_row([req_str(row, "id")?], |r| {
                            Ok(json!({
                                "id": r.get::<_, String>(0)?,
                                "rpc_id": r.get::<_, String>(1)?,
                                "method": r.get::<_, String>(2)?,
                                "thread_id": r.get::<_, String>(3)?,
                                "turn_id": r.get::<_, Option<String>>(4)?,
                                "item_id": r.get::<_, Option<String>>(5)?,
                                "approval_id": r.get::<_, Option<String>>(6)?,
                                "approval_type": r.get::<_, String>(7)?,
                                "title": r.get::<_, String>(8)?,
                                "detail": r.get::<_, Option<String>>(9)?,
                                "status": r.get::<_, String>(10)?,
                                "created_at": r.get::<_, String>(11)?,
                                "resolved_at": r.get::<_, Option<String>>(12)?,
                            }))
                        })
                        .optional()?
                        .unwrap_or(Value::Null)
                };
                results.push(json!({"changed":changed,"row":authoritative}));
            }
            Ok(json!({"status":"ok","results":results}))
        }
        _ => Err(invalid()),
    }
}
