//! Project frozen members without a writer lock. Revalidate the projection after
//! handoffs, then commit the receipt and reserve its one callback together.
use rusqlite::{params, Connection, Error, OptionalExtension, Result, TransactionBehavior};
use serde_json::{json, Value};

fn field<'a>(input: &'a Value, name: &str) -> Result<&'a str> {
    input[name].as_str().ok_or(Error::InvalidQuery)
}

fn plan(db: &Connection, batch: &str, input: &Value) -> Result<Value> {
    let meta = db
        .query_row(
            "SELECT parentId,delivery,receiptId,receiptWakePendingAt,receiptClaimAt
        FROM batches WHERE id=? AND receiptOutcome IS NULL",
            [batch],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                    r.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()?;
    let Some((parent, delivery, receipt, pending, claim)) = meta else {
        return Ok(json!({"status":"idle"}));
    };
    if claim
        .as_deref()
        .is_some_and(|s| s > input["expired"].as_str().unwrap_or(""))
    {
        return Ok(json!({"status":"idle"}));
    }
    if receipt.is_some() {
        // While a parent is busy, a single unread member keeps the barrier
        // pending. Avoid decoding any completions or acquiring a write lock.
        let unread: bool = pending.is_some()
            && db.query_row(
                "SELECT EXISTS(SELECT 1
            FROM batch_members b JOIN rounds r ON r.id=b.roundId AND r.taskId=b.taskId
            WHERE b.batchId=? AND b.parentId=? AND r.parentStopAt IS NULL
            AND (r.parentConsumedAt IS NULL OR r.parentConsumedVersion IS NOT r.resultVersion)
            AND r.deliveredAt IS NULL AND r.deliveryUncertainAt IS NULL)",
                params![batch, parent],
                |row| row.get(0),
            )?;
        return Ok(
            json!({"status":"existing","parentId":parent,"pending":pending,"delivery":delivery,"unread":unread}),
        );
    }
    let running: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM batch_members b
        LEFT JOIN rounds r ON r.id=b.roundId AND r.taskId=b.taskId
        WHERE b.batchId=? AND b.parentId=? AND (r.queueState='queued' OR
        (r.completion IS NULL AND r.queueState IS NOT 'cancelled'
        AND COALESCE(r.localState,'') NOT IN ('completed','cancelled','failed','interrupted'))))",
        params![batch, parent],
        |r| r.get(0),
    )?;
    if running && (delivery != "passive_then_barrier" || input["alert"] != true) {
        return Ok(json!({"status":"idle"}));
    }
    let mut members = crate::barrier_members::read(db, batch, &parent, !running)?;
    if members.is_empty() {
        return Ok(json!({"status":"idle"}));
    }
    if !members.iter().all(|m| m["terminal"] == true) {
        members.retain(|m| {
            m["state"] == "failed" && m["consumed"] == false && m["resultVersion"].is_string()
        });
        return Ok(json!({"status":"partial","parentId":parent,"members":members}));
    }
    // Do not pass long, plain logs through the JS event loop. Reports with
    // evidence markers still use the shared evidence-aware renderer.
    for m in &mut members {
        if let Some(result) = m.get_mut("result") {
            if let Some(text) = result.as_str() {
                if text.len() > 4000 && !text.contains(['验', '测', '未', '阻', '局', '风', '通'])
                {
                    if let Some((cut, _)) = text.char_indices().nth(3999) {
                        if text[cut..].chars().nth(1).is_some() {
                            *result = Value::String(format!("{}…", &text[..cut]));
                        }
                    }
                }
            }
        }
    }
    Ok(json!({"status":"ready","parentId":parent,"members":members}))
}

fn settle(db: &Connection, batch: &str, input: &Value) -> Result<Value> {
    let parent = field(input, "parentId")?;
    let now = field(input, "now")?;
    let meta=db.query_row("SELECT delivery,wakeOn,receiptId,receiptWakePendingAt FROM batches
        WHERE id=? AND parentId=? AND receiptOutcome IS NULL
        AND (receiptClaimAt IS NULL OR receiptClaimAt<=?)
        AND (receiptVersion IS NULL OR (receiptAckedVersion IS NOT receiptVersion AND receiptNotifiedVersion IS NOT receiptVersion))",
        params![batch,parent,field(input,"expired")?],|r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,
        r.get::<_,Option<String>>(2)?,r.get::<_,Option<String>>(3)?))).optional()?;
    let Some((delivery, wake, id, pending)) = meta else {
        return Ok(json!({"status":"idle"}));
    };
    let rows = crate::barrier_members::read(db, batch, parent, false)?;
    if rows.is_empty() {
        return Ok(json!({"status":"idle"}));
    }
    if input["action"] == "alert" {
        if rows.iter().all(|m| m["terminal"] == true) {
            return Ok(json!({"status":"changed"}));
        }
        let notice = crate::barrier_alert::claim(
            db,
            batch,
            parent,
            field(input, "roundId")?,
            field(input, "version")?,
            now,
        )?;
        return Ok(json!({"status":"alert","notice":notice}));
    }
    let created = id.is_none();
    if created {
        let Some(summary) = input["members"].as_array() else {
            return Ok(json!({"status":"changed"}));
        };
        if rows.len() != summary.len()
            || rows.iter().zip(summary).any(|(r, m)| {
                r["terminal"] != true
                    || ["taskId", "roundId", "ordinal", "state", "resultVersion"]
                        .iter()
                        .any(|key| r[*key] != m[*key])
            })
        {
            return Ok(json!({"status":"changed"}));
        }
        if !crate::barrier_receipt::persist(db, batch, parent, now, &input["members"])? {
            return Ok(json!({"status":"idle"}));
        }
    }
    let consumed = rows.iter().all(|m| m["consumed"] == true);
    let mut suppress = Vec::new();
    let mut escalated = false;
    if delivery == "passive_then_barrier" {
        for m in &rows {
            if !m["deliveredAt"].is_null() || !m["deliveryUncertainAt"].is_null() {
                escalated = true
            } else if !m["parentNotifiedAt"].is_null() {
                if let Some(id) = m["notificationId"].as_str() {
                    suppress.push(id)
                }
            }
        }
    }
    let outcome = if delivery == "wait" || delivery == "passive" {
        Some(delivery.as_str())
    } else if escalated {
        Some("escalated")
    } else if wake != "all" {
        Some("per-member")
    } else if consumed {
        Some("consumed")
    } else if input["callback"] != true {
        Some("notified")
    } else {
        None
    };
    let (receipt_id, version): (String, String) = db.query_row(
        "SELECT receiptId,receiptVersion FROM batches WHERE id=?",
        [batch],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let mut reply = json!({"status":"settled","id":receipt_id,"progress":created&&!consumed,"suppress":suppress,"outcome":outcome});
    if let Some(reason) = outcome {
        db.execute("UPDATE batches SET receiptOutcome=?,receiptWakePendingAt=NULL,receiptClaimAt=NULL WHERE id=?",params![reason,batch])?;
        return Ok(reply);
    }
    let active = input["active"] == true;
    let first = active && pending.is_none();
    if first {
        db.execute(
            "UPDATE batches SET receiptWakePendingAt=? WHERE id=?",
            params![now, batch],
        )?;
    }
    let urgent = rows
        .iter()
        .filter_map(|m| {
            if m["state"] == "failed" {
                m["error"].as_str()
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    let waiting = active
        && (delivery == "passive_then_barrier"
            || (input["urgent"] != true
                && !pending
                    .as_deref()
                    .is_some_and(|s| s <= input["due"].as_str().unwrap_or(""))));
    if !waiting {
        db.execute(
            "UPDATE batches SET receiptClaimAt=? WHERE id=?",
            params![now, batch],
        )?;
    }
    if first || !waiting {
        let payload: String = db.query_row(
            "SELECT receiptPayload FROM batches WHERE id=? AND receiptVersion=?",
            params![batch, version],
            |r| r.get(0),
        )?;
        reply["receipt"] = serde_json::from_str(&payload).map_err(|_| Error::InvalidQuery)?;
        reply["errors"] = json!(urgent);
        // Keep accounting outside the persisted receipt and its version.
        reply["activity"] = Value::Array(rows.iter().map(|m| json!({
            "roundId": m["roundId"], "inputTokens": m["inputTokens"],
            "cachedInputTokens": m["cachedInputTokens"], "lastModelAt": m["lastModelAt"]
        })).collect());
        reply["publish"] = json!(first);
        reply["notify"] = json!(!waiting);
    }
    Ok(reply)
}

// Rotate through pending batches. A long-running first page must never
// starve a completed batch after a restart.
pub fn scan(db: &Connection, after: i64) -> Result<Value> {
    let mut stmt=db.prepare("SELECT id,rowid,parentId,delivery,
        receiptId IS NULL AND EXISTS(
            SELECT 1 FROM batch_members m LEFT JOIN rounds r ON r.id=m.roundId AND r.taskId=m.taskId
            WHERE m.batchId=b.id AND m.parentId=b.parentId AND
            (r.queueState='queued' OR (r.completion IS NULL AND r.queueState IS NOT 'cancelled'
              AND COALESCE(r.localState,'') NOT IN ('completed','cancelled','failed','interrupted'))))
        FROM batches b WHERE receiptOutcome IS NULL AND rowid>? ORDER BY rowid LIMIT 32")?;
    for cursor in [after, 0] {
        let mut rows = stmt.query([cursor])?;
        let mut count = 0;
        let mut last = 0i64;
        let mut ready = Vec::new();
        while let Some(row) = rows.next()? {
            count += 1;
            last = row.get(1)?;
            let running: bool = row.get(4)?;
            if running && row.get::<_, String>(3)? != "passive_then_barrier" {
                continue;
            }
            ready.push(json!({"id":row.get::<_,String>(0)?,"parentId":row.get::<_,String>(2)?,"running":running}));
        }
        if count != 0 || cursor == 0 {
            return Ok(
                json!({"status":"page","count":count,"after":if count==32{last}else{0},"rows":ready}),
            );
        }
    }
    unreachable!()
}

pub fn write(db: &mut Connection, input: Value) -> Result<Value> {
    let batch = field(&input, "batchId")?;
    let action = field(&input, "action")?;
    if action == "plan" {
        let tx = db.transaction()?;
        let result = plan(&tx, batch, &input)?;
        tx.commit()?;
        return Ok(result);
    }
    if action == "release" {
        crate::barrier_alert::release(
            db,
            field(&input, "roundId")?,
            field(&input, "version")?,
            field(&input, "claim")?,
        )?;
        return Ok(json!({"status":"released"}));
    }
    if matches!(action, "sent" | "failed" | "defer") {
        let changed=db.execute("UPDATE batches SET receiptClaimAt=NULL,
            receiptNotifiedAt=CASE WHEN ?1='sent' THEN ?2 ELSE receiptNotifiedAt END,
            receiptNotifiedVersion=CASE WHEN ?1='sent' THEN receiptVersion ELSE receiptNotifiedVersion END,
            receiptWakePendingAt=CASE WHEN ?1='sent' THEN NULL ELSE receiptWakePendingAt END,
            receiptOutcome=CASE WHEN ?1='sent' THEN 'notified' ELSE NULL END,
            receiptError=?3 WHERE id=?4 AND receiptId=?5 AND receiptVersion=?6 AND receiptClaimAt=?7
            AND receiptOutcome IS NULL AND receiptAckedVersion IS NOT receiptVersion",
            params![action,field(&input,"now")?,input["error"].as_str(),batch,field(&input,"id")?,
                    field(&input,"version")?,field(&input,"claim")?])?;
        return Ok(json!({"status":if changed>0{"recorded"}else{"obsolete"}}));
    }
    if !matches!(action, "settle" | "alert") {
        return Err(Error::InvalidQuery);
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let result = settle(&tx, batch, &input)?;
    tx.commit()?;
    Ok(result)
}
