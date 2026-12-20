//! Gemini workspace mail. The host checks each distinct project directory
//! against the OAuth root before this worker can return text or mark a row.
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "op")]
pub enum Op {
    #[serde(rename = "externalPaths")]
    Paths { parent: String },
    #[serde(rename = "externalPage", rename_all = "camelCase")]
    Page {
        parent: String,
        paths: Vec<String>,
        limit: i64,
        after_message_id: Option<String>,
        unread_only: Option<bool>,
        read_message_ids: Option<Vec<String>>,
    },
    #[serde(rename = "claimGuide")]
    Claim {
        parent: String,
        child: String,
        id: String,
    },
    #[serde(rename = "finishGuide")]
    Finish {
        parent: String,
        child: String,
        id: String,
        guide: String,
    },
}

const NOW: &str = "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')";
pub fn run(db: &Connection, op: Op) -> rusqlite::Result<Value> {
    let parent = match &op {
        Op::Paths { parent }
        | Op::Page { parent, .. }
        | Op::Claim { parent, .. }
        | Op::Finish { parent, .. } => parent,
    };
    if !parent.starts_with("gemini-remote:") {
        return Err(rusqlite::Error::InvalidQuery);
    }
    match op {
        Op::Paths { parent } => {
            let mut stmt=db.prepare("SELECT projectPath FROM peer_messages WHERE senderTaskId=?1 AND senderChildId=?1 AND grantId IS NULL
                UNION SELECT projectPath FROM peer_messages WHERE targetTaskId=?1 AND targetChildId=?1 AND grantId IS NULL")?;
            let paths = stmt
                .query_map([parent], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(json!({"paths":paths}))
        }
        Op::Claim { parent, child, id } => {
            let accepted=db.execute("UPDATE peer_messages SET guide='pending' WHERE id=?1 AND senderTaskId=?2 AND senderChildId=?2
              AND targetChildId=?3 AND targetTaskId=?3 AND state='inboxed' AND guide IS NULL AND grantId IS NULL
              AND hintClaim IS NULL AND injectedAt IS NULL AND hintedAt IS NULL AND readAt IS NULL
              AND (expiresAt IS NULL OR expiresAt>strftime('%Y-%m-%dT%H:%M:%fZ','now'))",params![id,parent,child])?;
            Ok(json!({"ok":accepted==1}))
        }
        Op::Finish {
            parent,
            child,
            id,
            guide,
        } => {
            db.execute("UPDATE peer_messages SET guide=?1,hintedAt=CASE WHEN ?1='failed' THEN hintedAt ELSE strftime('%Y-%m-%dT%H:%M:%fZ','now') END
              WHERE id=?2 AND senderTaskId=?3 AND senderChildId=?3 AND targetTaskId=?4 AND targetChildId=?4 AND guide='pending'",params![guide,id,parent,child])?;
            Ok(json!({"ok":true}))
        }
        Op::Page {
            parent,
            paths,
            limit,
            after_message_id,
            unread_only,
            read_message_ids,
        } => {
            let marks = read_message_ids.unwrap_or_default();
            let paths = serde_json::to_string(&paths).map_err(|_| rusqlite::Error::InvalidQuery)?;
            let tx = Transaction::new_unchecked(
                db,
                if marks.is_empty() {
                    TransactionBehavior::Deferred
                } else {
                    TransactionBehavior::Immediate
                },
            )?;
            let now: String = tx.query_row(NOW, [], |r| r.get(0))?;
            let pos = if let Some(id) = after_message_id {
                let pos=tx.query_row("SELECT rowid FROM peer_messages WHERE id=?1 AND grantId IS NULL
                  AND ((senderTaskId=?2 AND senderChildId=?2) OR (targetTaskId=?2 AND targetChildId=?2))
                  AND projectPath IN (SELECT value FROM json_each(?3))",params![id,parent,paths],|r|r.get::<_,i64>(0)).optional()?;
                if pos.is_none() {
                    return Ok(json!({"error":"Invalid message cursor."}));
                }
                pos
            } else {
                None
            };
            let mut marked = Vec::new();
            if !marks.is_empty() {
                let mut update=tx.prepare("UPDATE peer_messages SET state='read',readAt=?1 WHERE id=?2 AND targetTaskId=?3 AND targetChildId=?3
                 AND projectPath IN (SELECT value FROM json_each(?4)) AND state='inboxed' AND grantId IS NULL
                 AND (ackPolicy IS NULL OR ackStatus IS NOT NULL)
                 AND (expiresAt IS NULL OR expiresAt>?1)")?;
                for mid in marks {
                    if update.execute(params![now, mid, parent, paths])? == 1 {
                        marked.push(mid)
                    }
                }
            }
            let order = if pos.is_some() { "ASC" } else { "DESC" };
            let unread = unread_only.unwrap_or(false);
            let side = |s: &str| {
                format!("SELECT * FROM (SELECT rowid AS pos FROM peer_messages INDEXED BY peer_history_{s}
                WHERE {s}TaskId=?1 AND {s}ChildId=?1 AND rowid>?2 AND grantId IS NULL
                AND projectPath IN (SELECT value FROM json_each(?3)) AND (?4=0 OR (state='inboxed' AND (expiresAt IS NULL OR expiresAt>?5)))
                ORDER BY rowid {order} LIMIT ?6)")
            };
            let mut branches = side("target");
            if !unread {
                branches.push_str(" UNION ALL ");
                branches.push_str(&side("sender"))
            }
            let sql=format!("WITH page AS MATERIALIZED ({branches} ORDER BY pos {order} LIMIT ?6)
                SELECT m.id,m.senderTaskId,m.senderChildId,m.targetChildId,m.kind,m.replyTo,m.state,m.text,m.createdAt,m.readAt,m.processedAt,m.processedBy,m.repliedAt,m.repliedBy,m.injectedAt,m.guide,m.ackPolicy,m.ackStatus
                FROM page JOIN peer_messages m ON m.rowid=page.pos ORDER BY page.pos ASC");
            let rows = {
                let mut stmt = tx.prepare(&sql)?;
                let names: Vec<String> = stmt.column_names().map(str::to_owned).collect();
                let items = stmt.query_map(
                    params![
                        parent,
                        pos.unwrap_or(i64::MIN),
                        paths,
                        unread,
                        now,
                        limit.clamp(1, 30)
                    ],
                    |r| {
                        let mut item = serde_json::Map::new();
                        for (i, name) in names.iter().enumerate() {
                            let value = if name == "text" {
                                Value::String(
                                    r.get_ref(i)?
                                        .as_str()
                                        .map_err(|_| rusqlite::Error::InvalidQuery)?
                                        .chars()
                                        .take(501)
                                        .collect(),
                                )
                            } else {
                                json!(r.get::<_, Option<String>>(i)?)
                            };
                            item.insert(name.clone(), value);
                        }
                        Ok(Value::Object(item))
                    },
                )?;
                items.collect::<rusqlite::Result<Vec<_>>>()?
            };
            tx.commit()?;
            Ok(json!({"marked":marked,"rows":rows}))
        }
    }
}
