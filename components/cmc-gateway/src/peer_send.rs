//! One commit covers handshake, delivery limits, replacement, reply and insertion.
//! The gateway resolves live sessions and canonical projects. Recheck durable
//! identities and permissions after acquiring SQLite's writer slot.
use super::peer_history_rows;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde_json::{json, Value};
#[path = "peer_send_grant.rs"]
mod peer_send_grant;
#[path = "peer_send_marks.rs"]
mod peer_send_marks;
#[path = "peer_send_virtual.rs"]
mod peer_send_virtual;

pub(super) enum Error {
    Db(rusqlite::Error),
    Rate(String),
    Reject(String),
}
pub(super) type Result<T> = std::result::Result<T, Error>;
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Self::Db(e)
    }
}
fn reject<T>(reason: &str) -> Result<T> {
    Err(Error::Reject(reason.to_owned()))
}

pub fn run(db: &Connection, input: Value) -> rusqlite::Result<Value> {
    match send(db, input) {
        Ok(result) => Ok(result),
        Err(Error::Db(e)) => Err(e),
        Err(Error::Rate(error)) => Ok(json!({"error":error,"statusCode":429,"errorKind":"rate","errorReason":"send_rate_limited"})),
        Err(Error::Reject(error)) => Ok(json!({"error":error,"errorKind":"reject","errorReason":"send_rejected"})),
    }
}

fn binding(db: &Connection, side: &Value) -> Result<()> {
    if side["task"]==true && !db.query_row("SELECT EXISTS(SELECT 1 FROM tasks WHERE id=? AND childId=? AND parentId=? AND projectPath=? AND hidden=0 AND workflowRunId IS ? AND workflowNodeId IS ?)",
        params![side["id"].as_str(),side["child"].as_str(),side["parent"].as_str(),side["project"].as_str(),side["run"].as_str(),side["node"].as_str()],|r|r.get::<_,bool>(0))?{
        return reject("子任务会话已关闭或绑定发生变化，消息未投递")
    }
    if let Some(run) = side["run"].as_str() {
        let state = db
            .query_row(
                "SELECT closedAt,generation FROM workflow_runs WHERE runId=?",
                [run],
                |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()?;
        if state.as_ref().is_some_and(|s| s.0.is_some())
            || state.map(|s| s.1) != side["generation"].as_i64()
        {
            return reject("目标运行已结束或轮次发生变化，不能接收 peer 消息");
        }
    }
    Ok(())
}

// Two gateways can both finish the first contact before either inserts the
// grant row. Reuse the active row bound to exactly the same two endpoints.
// Direct contact rows do not expire; only explicit revocation closes them.
fn contact(db: &Connection, grant: &mut Value) -> Result<bool> {
    let winner=db.query_row("SELECT id,directUntil FROM peer_grants WHERE leftId=?1 AND rightId=?2
        AND leftChild=?3 AND rightChild=?4 AND leftProject=?5 AND rightProject=?6 AND maxMessages=0
        AND revokedAt IS NULL AND rowid=(SELECT max(rowid) FROM peer_grants WHERE leftId=?1 AND rightId=?2)",
        params![grant["leftId"].as_str(),grant["rightId"].as_str(),grant["leftChild"].as_str(),grant["rightChild"].as_str(),grant["leftProject"].as_str(),grant["rightProject"].as_str()],
        |r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?))).optional()?;
    if let Some((id, until)) = winner {
        grant["id"] = Value::String(id);
        grant["directUntil"] = until.map(Value::String).unwrap_or(Value::Null);
        return Ok(false);
    }
    Ok(true)
}

// Bounded non-direct traffic keeps its transport rails inside the writer
// transaction: per-pair in-flight rows and one workflow run's message budget.
// Direct main-to-main mail is inboxed at insert (not queued) and carries no
// workflow scope, so ordinary direct chat is not gated here.
fn limits(db: &Connection, req: &Value, row: &Value) -> Result<()> {
    let sender = row["senderTaskId"].as_str().unwrap_or_default();
    let target = row["targetTaskId"].as_str().unwrap_or_default();
    let pending: i64 = db.query_row(
        "SELECT COUNT(*) FROM peer_messages WHERE state IN ('queued','sending') \
         AND ((senderTaskId=?1 AND targetTaskId=?2) OR (senderTaskId=?2 AND targetTaskId=?1))",
        params![sender, target],
        |r| r.get(0),
    )?;
    if pending >= 6 {
        return Err(Error::Rate(
            "双方之间排队中的 peer 消息过多，请先等待现有消息送达".into(),
        ));
    }
    if let Some(scope) = req["workflowScope"].as_str().filter(|value| !value.is_empty()) {
        let used: i64 = db.query_row(
            "SELECT COUNT(*) FROM peer_messages WHERE parentId=?1",
            params![scope],
            |r| r.get(0),
        )?;
        if used >= 48 {
            return Err(Error::Rate(format!(
                "此工作流已达到通信上限（{} 条），请在当前步骤汇总结论",
                48
            )));
        }
    }
    Ok(())
}

/// Explicit-handoff receipts. Unspecified (`none`/absent) stays NULL and the
/// message behaves exactly as before; stored values are checked again when a
/// reply quotes the original row in `quote`.
fn normalize_ack(row: &mut Value, is_virtual: bool) -> Result<()> {
    let policy = if row["ackPolicy"].is_null() {
        None
    } else {
        match row["ackPolicy"].as_str() {
            Some("none") | Some("") => None,
            Some(p @ ("received" | "completed")) => Some(p.to_owned()),
            _ => return reject("ackPolicy 仅支持 none、received 或 completed"),
        }
    };
    row["ackPolicy"] = policy.clone().map(Value::String).unwrap_or(Value::Null);
    if policy.is_some() && row["kind"] != "ask" {
        return reject("显式交接回执只能用于 ask 消息");
    }
    let status = if row["ackStatus"].is_null() {
        None
    } else {
        match row["ackStatus"].as_str() {
            Some("") => None,
            Some(s @ ("received" | "completed" | "blocked")) => Some(s.to_owned()),
            _ => return reject("ackStatus 仅支持 received、completed 或 blocked"),
        }
    };
    row["ackStatus"] = status.clone().map(Value::String).unwrap_or(Value::Null);
    if status.is_some() && row["kind"] != "reply" {
        return reject("ackStatus 只能用于回复显式交接的 reply 消息");
    }
    if status.is_some() && row["replyTo"].as_str().is_none() {
        return reject("ackStatus 必须带 replyTo 指向原交接消息");
    }
    if is_virtual && (policy.is_some() || status.is_some()) {
        return reject("显式交接回执仅支持本地 peer 消息");
    }
    Ok(())
}

const DEFAULT_ASK_BUDGET: i64 = 16;
const MAX_ASK_BUDGET: i64 = 64;

/// Mirror of `policy::huddle::huddle_next_budget`: halving decay, floor at 0.
fn next_ask_budget(parent_budget: i64) -> i64 {
    if parent_budget <= 0 {
        0
    } else {
        parent_budget / 2
    }
}

fn parse_chain_path(raw: Option<&str>) -> Vec<String> {
    raw.and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
        .unwrap_or_default()
}

/// Dynamic ask-tree loop guard and halving budget enforcement executed inside
/// the writer transaction. Replies along `replyTo` inherit their parent ask's
/// metadata without halving or loop-rejecting so answering A->B back to A is
/// never mistaken for a forwarding cycle.
fn enforce_ask_chain(db: &Connection, req: &Value, row: &mut Value) -> Result<()> {
    let sender = row["senderTaskId"].as_str().unwrap_or_default().to_owned();
    let target = row["targetTaskId"].as_str().unwrap_or_default().to_owned();
    let msg_id = row["id"].as_str().unwrap_or_default().to_owned();
    let kind = row["kind"].as_str().unwrap_or("tell").to_owned();
    let reply_to = row["replyTo"].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let req_root = row["rootAskId"]
        .as_str()
        .or_else(|| req["rootAskId"].as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let parent_ask_id = req["parentAskId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| if kind != "reply" { req_root.clone() } else { None });

    if kind == "reply" {
        if let Some(qid) = reply_to.as_deref() {
            let inherited: Option<(Option<String>, Option<String>, Option<i64>)> = db
                .query_row(
                    "SELECT rootAskId, chainPath, budget FROM peer_messages WHERE id=?1",
                    params![qid],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()?;
            if let Some((root, chain, budget)) = inherited {
                row["rootAskId"] = root.map(Value::String).unwrap_or_else(|| json!(qid));
                row["chainPath"] = chain
                    .map(Value::String)
                    .unwrap_or_else(|| json!(serde_json::to_string(&vec![target.clone()]).unwrap_or_else(|_| "[]".into())));
                row["budget"] = json!(budget.unwrap_or(DEFAULT_ASK_BUDGET));
                return Ok(());
            }
        }
    }

    if let Some(ancestor_id) = parent_ask_id.as_deref() {
        let ancestor: Option<(String, Option<String>, Option<String>, Option<i64>)> = db
            .query_row(
                "SELECT senderTaskId, rootAskId, chainPath, budget FROM peer_messages WHERE id=?1",
                params![ancestor_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((anc_sender, anc_root, anc_chain, anc_budget)) = ancestor else {
            return reject("引用的来源提问不存在，无法校验提问链");
        };
        let mut chain = parse_chain_path(anc_chain.as_deref());
        if chain.is_empty() && !anc_sender.is_empty() {
            chain.push(anc_sender);
        }
        if !target.is_empty() && chain.iter().any(|node| node == &target) {
            return reject("检测到多跳提问成环，已拦截");
        }
        let next_budget = next_ask_budget(anc_budget.unwrap_or(DEFAULT_ASK_BUDGET));
        if next_budget <= 0 {
            return reject("跨节点提问额度已耗尽，请交由父会话汇总");
        }
        if !sender.is_empty() && !chain.iter().any(|node| node == &sender) {
            chain.push(sender.clone());
        }
        let root_id = anc_root.unwrap_or_else(|| ancestor_id.to_owned());
        row["rootAskId"] = json!(root_id);
        row["chainPath"] = json!(serde_json::to_string(&chain).unwrap_or_else(|_| "[]".into()));
        row["budget"] = json!(next_budget);
        return Ok(());
    }

    // Fresh root ask/tell: server initializes rootAskId, chainPath and clamped budget.
    let initial_budget = row["budget"]
        .as_i64()
        .or_else(|| req["budget"].as_i64())
        .unwrap_or(DEFAULT_ASK_BUDGET)
        .clamp(1, MAX_ASK_BUDGET);
    let chain = if sender.is_empty() {
        Vec::new()
    } else {
        vec![sender]
    };
    row["rootAskId"] = json!(if msg_id.is_empty() { None::<&str> } else { Some(msg_id.as_str()) });
    row["chainPath"] = json!(serde_json::to_string(&chain).unwrap_or_else(|_| "[]".into()));
    row["budget"] = json!(initial_budget);
    Ok(())
}

fn quote(db: &Connection, req: &Value, row: &mut Value, now: &str) -> Result<()> {
    let host = row["senderTaskId"] == "host";
    let mut answer_idle = false;
    if let Some(id) = row["replyTo"].as_str() {
        let quoted=db.query_row("SELECT kind,state,deliveryMode,depth,expiresAt,ackPolicy,ackStatus FROM peer_messages
            WHERE id=? AND senderTaskId=? AND senderChildId=? AND (? OR (targetTaskId=? AND targetChildId=? AND projectPath=? AND grantId IS ?))",
            params![id,row["targetTaskId"].as_str(),row["targetChildId"].as_str(),host,row["senderTaskId"].as_str(),row["senderChildId"].as_str(),req["quoteProject"].as_str(),row["grantId"].as_str()],
            |r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,i64>(3)?,r.get::<_,Option<String>>(4)?,r.get::<_,Option<String>>(5)?,r.get::<_,Option<String>>(6)?))).optional()?;
        let Some((kind, state, mode, depth, expiry, ack_policy, acked)) = quoted else {
            return reject("回复引用必须是对方发给本任务的消息，且使用同一通信授权");
        };
        if !matches!(state.as_str(), "delivered" | "inboxed" | "read")
            && !(mode == "mailbox" && state == "queued")
        {
            return reject("回复引用的消息尚未送达");
        }
        if expiry.as_deref().is_some_and(|t| t <= now) {
            return reject("回复引用的消息已过期，请新开一条 ask 或 tell");
        }
        if depth >= 8 {
            return reject("peer 自动往返已达上限（8 轮），请交由父会话决定是否继续");
        }
        if !host && kind == "reply" {
            return reject("不能继续回复回执，请新开一条 ask 或 tell");
        }
        // Judge the receipt against the original row's policy. A received-only
        // handoff may close as received (explicit or omitted) or blocked; a
        // completed handoff must say completed/blocked explicitly — an
        // ordinary reply never reports completion. The effective status is
        // normalized onto this reply row here and stamped onto the original
        // in the same transaction by peer_send_marks.
        let requested = row["ackStatus"].as_str().map(str::to_owned);
        if ack_policy.is_some() && acked.is_some() {
            return reject("该交接已回执，不能重复结案");
        }
        let effective = match (ack_policy.as_deref(), requested.as_deref()) {
            (None, None) => None,
            (None, Some(_)) => return reject("原消息未要求交接回执，不能携带 ackStatus"),
            (Some("received"), None) => Some("received".to_owned()),
            (Some("received"), Some(s @ ("received" | "blocked"))) => Some(s.to_owned()),
            (Some("received"), Some(_)) => {
                return reject("该交接仅要求 received 回执，不能以 completed 结案")
            }
            (Some("completed"), Some(s @ ("completed" | "blocked"))) => Some(s.to_owned()),
            (Some("completed"), None) => {
                return reject("完成型交接必须明确回复 completed 或 blocked，不能以普通回复结案")
            }
            (Some("completed"), Some(_)) => return reject("完成型交接不能以 received 结案"),
            (Some(_), _) => return reject("原消息的 ackPolicy 不合法"),
        };
        row["ackStatus"] = effective.map(Value::String).unwrap_or(Value::Null);
        answer_idle = !host && kind == "ask" && req["target"]["run"].is_null();
        row["expiresAt"] = json!(expiry);
        row["depth"] = json!(depth + 1);
    }
    if req["idleDenied"] == true && !answer_idle {
        return reject("目标会话尚未运行或不在可见范围，不能接收 peer 消息");
    }
    Ok(())
}

fn send(conn: &Connection, mut req: Value) -> Result<Value> {
    let db = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let now = db.query_row(
        "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        [],
        |r| r.get::<_, String>(0),
    )?;
    let mut row = req["row"].take();
    row["createdAt"] = json!(now);
    normalize_ack(&mut row, matches!(req["op"].as_str(), Some("receiveVirtual" | "sendVirtual")))?;
    if req["op"] == "receiveVirtual" {
        let field = |key: &str| req[key].as_str().ok_or(rusqlite::Error::InvalidQuery);
        if row["expiresAt"]
            .as_str()
            .is_some_and(|end| end <= now.as_str())
        {
            return reject("消息已过期，未投递");
        }
        let result = super::peer_receive_virtual::receive(
            &db,
            &row,
            field("child")?,
            field("taskProject")?,
            &now,
        )?;
        db.commit()?;
        return Ok(result);
    }
    binding(&db, &req["sender"])?;
    if row["expiresAt"]
        .as_str()
        .is_some_and(|end| end <= now.as_str())
    {
        return reject("消息已过期，未投递");
    }
    if req["op"] == "sendVirtual" {
        let mut result = peer_send_virtual::send(&db, &row, &now)?;
        result["createdAt"] = json!(now);
        db.commit()?;
        return Ok(result);
    }
    binding(&db, &req["target"])?;
    let mut grant = req["grant"].take();
    let offer = req["offer"] == true && contact(&db, &mut grant)?;
    if !grant.is_null() {
        row["grantId"] = grant["id"].clone();
        if !offer && !db.query_row("SELECT EXISTS(SELECT 1 FROM peer_grants WHERE id=? AND revokedAt IS NULL)",
            params![grant["id"].as_str()],|r|r.get::<_,bool>(0))?{return reject("跨项目通信授权已撤销")}
    }
    if let (Some(sender), Some(key)) = (
        row["senderTaskId"].as_str(),
        row["clientRequestId"].as_str(),
    ) {
        if let Some(old) = peer_history_rows::sent(&db, sender, key)? {
            if [
                "fingerprint",
                "senderChildId",
                "targetTaskId",
                "targetChildId",
                "grantId",
                // ackStatus is excluded: an omitted status on a received-policy
                // reply is stored as its effective value, so a replay must
                // compare equal; the first committed verdict wins.
                "ackPolicy",
            ]
            .iter()
            .any(|&k| old[k] != row[k])
            {
                return reject("请求 ID 已用于其他 peer 消息");
            }
            // Replays never consume grants, replace mail, or emit arrival events.
            return Ok(json!({"duplicate":true,"row":old}));
        }
    }
    quote(&db, &req, &mut row, &now)?;
    enforce_ask_chain(&db, &req, &mut row)?;
    limits(&db, &req, &row)?;
    if !grant.is_null() {
        peer_send_grant::apply(&db, &mut row, &grant, offer, &now)?
    }
    peer_send_marks::apply(&db, &row, req["replace"].as_str(), &now)?;
    let text = |key: &str| row[key].as_str();
    let budget = row["budget"].as_i64().unwrap_or(DEFAULT_ASK_BUDGET);
    db.execute("INSERT INTO peer_messages(id,roundId,senderTaskId,senderChildId,targetTaskId,targetChildId,
        replyTo,parentId,projectPath,text,fingerprint,deliveryPolicy,deliveryMode,depth,state,createdAt,
        deliveredAt,clientRequestId,grantId,kind,expiresAt,senderHintedAt,ackPolicy,ackStatus,rootAskId,chainPath,budget)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params![text("id"),text("roundId"),text("senderTaskId"),text("senderChildId"),text("targetTaskId"),text("targetChildId"),
        text("replyTo"),text("parentId"),text("projectPath"),text("text"),text("fingerprint"),text("deliveryPolicy"),text("deliveryMode"),
        row["depth"].as_i64(),text("state"),now,(row["deliveryMode"]=="mailbox").then_some(&now),text("clientRequestId"),text("grantId"),text("kind"),text("expiresAt"),
        (req["senderHinted"]==true).then_some(&now),text("ackPolicy"),text("ackStatus"),text("rootAskId"),text("chainPath"),budget])?;
    db.commit()?;
    let mut result = json!({"duplicate":false,"depth":row["depth"],"createdAt":now,"expiresAt":row["expiresAt"],"grantId":row["grantId"],"rootAskId":row["rootAskId"],"chainPath":row["chainPath"],"budget":budget});
    if let Some(policy) = text("ackPolicy") {
        result["ackPolicy"] = json!(policy);
    }
    // Always present on a fresh send: the effective verdict (a received-only
    // handoff replied without a status resolves to "received" in quote()).
    result["ackStatus"] = text("ackStatus").map_or(Value::Null, |s| json!(s));
    Ok(result)
}
