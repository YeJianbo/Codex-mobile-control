//! Settle the observed request, never the task's next turn. Completions,
//! peer evidence, token deltas and claim release share a single commit.
use rusqlite::{params, Connection, Error, OptionalExtension, Result, TransactionBehavior};
use serde_json::{json, Value};
#[path = "task_ack.rs"]
mod task_ack;
pub(crate) use task_ack::withdraw;
#[path = "task_cooldown.rs"]
mod task_cooldown;
#[path = "task_dispatch.rs"]
mod task_dispatch;
#[path = "task_queue_write.rs"]
mod task_queue_write;
#[path = "task_stop.rs"]
mod task_stop;

struct Prior {
    version: Option<String>,
    notification: Option<String>,
    batch: bool,
    callback: bool,
    stopped: bool,
    pending: bool,
    consumed: bool,
    has_payload: bool,
    barrier_only: bool,
    already_notified: bool,
}

pub fn write(db: &mut Connection, input: Value) -> Result<Value> {
    if let Some(action) = input["action"].as_str() {
        if action.starts_with("queueWrite") {
            return task_queue_write::write(db, &input);
        }
        if action.starts_with("cooldownWrite") {
            return task_cooldown::write(db, &input);
        }
    }
    if matches!(
        input["action"].as_str(),
        Some("deliveryOutcome" | "consumeRound")
    ) {
        return task_ack::outcome(db, &input);
    }
    if input["action"] == "ackReceipt" {
        return task_ack::write(db, &input);
    }
    if matches!(
        input["action"].as_str(),
        Some(
            "dispatchGuard"
                | "dispatchRotate"
                | "dispatchWorkflowClosed"
                | "dispatchWorkflowClaim"
                | "dispatchWorkflowInjected"
                | "dispatchFailed"
                | "steerReserve"
                | "steerDelivery"
                | "bindTask"
                | "inspectFailNoChild"
                | "inspectClearRecovery"
                | "inspectLocalState"
        )
    ) {
        return task_dispatch::write(db, &input);
    }
    if matches!(
        input["action"].as_str(),
        Some(
            "stopCancelQueued"
                | "stopCancelBatchQueued"
                | "stopDefer"
                | "stopClearPending"
                | "stopMarkParent"
                | "stopWithdrawParent"
                | "stopMarkInterrupted"
        )
    ) {
        return task_stop::write(db, &input);
    }
    if input["notice"].is_string() {
        if input["withdraw"] == true {
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let answer = crate::notice_claim::write(&tx, &input)?;
            tx.commit()?;
            return Ok(answer);
        }
        return crate::notice_claim::write(db, &input);
    }
    let field = |k: &str| input[k].as_str().ok_or(Error::InvalidQuery);
    let task = field("taskId")?;
    let round = field("roundId")?;
    let state = field("state")?;
    let now = field("now")?;
    if !matches!(state, "completed" | "failed" | "interrupted") {
        return Err(Error::InvalidQuery);
    }
    // Hash and encode before taking the WAL writer lock.
    let (version, id, payload) = crate::terminal_payload::build(&input)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let row=tx.query_row(
        "SELECT r.resultVersion,r.notificationId,r.batchId IS NOT NULL,r.notifyParent=1,
                r.parentStopAt IS NOT NULL,r.wakePendingAt IS NOT NULL,
                r.parentConsumedAt IS NOT NULL AND (r.parentConsumedVersion IS NULL OR r.parentConsumedVersion IS r.resultVersion),
                r.completion IS NOT NULL,
                EXISTS(SELECT 1 FROM batches b WHERE b.id=r.batchId
                    AND (b.wakeOn='all' OR b.delivery IN ('wait','passive'))),
                (r.parentConsumedAt IS NOT NULL AND r.parentConsumedVersion IS ?6)
                  OR (r.deliveredAt IS NOT NULL AND r.deliveredVersion IS ?6)
                  OR (r.deliveryUncertainAt IS NOT NULL AND r.deliveryUncertainVersion IS ?6)
                  OR (r.parentNotifiedAt IS NOT NULL AND r.parentNotifiedVersion IS ?6)
           FROM rounds r JOIN tasks t ON t.id=r.taskId
          WHERE r.id=?1 AND r.taskId=?2 AND r.requestId=?3 AND t.parentId=?4
            AND r.queueState IS NULL AND r.localState IS ?5",
        params![round,task,field("requestId")?,field("parentId")?,input["localState"].as_str(),version],
        |r| Ok(Prior {
            version: r.get(0)?, notification: r.get(1)?, batch: r.get(2)?,
            callback: r.get(3)?, stopped: r.get(4)?, pending: r.get(5)?,
            consumed: r.get(6)?, has_payload: r.get(7)?,
            barrier_only: r.get(8)?, already_notified: r.get(9)?,
        })
    ).optional()?;
    let Some(prior) = row else {
        return Ok(json!({"status":"changed"}));
    };
    let changed = prior.version.as_deref() != Some(&version);
    if changed && prior.version.as_deref() != input["observedVersion"].as_str() {
        return Ok(json!({"status":"changed"}));
    }
    let stopped = prior.stopped && state == "interrupted";
    let parent_read = input["consumeByParentId"].as_str() == Some(field("parentId")?);
    if (stopped || parent_read)
        && input["expectedVersion"]
            .as_str()
            .is_some_and(|v| v != version)
    {
        return Ok(json!({"status":"changed"}));
    }
    // A version probe only claims a changed result. Compare against the
    // final payload here, not against a separate, potentially older read.
    let consume = stopped || (parent_read && input["knownVersion"].as_str() != Some(&version));
    let (latest, released) = crate::terminal_usage::settle(
        &tx,
        task,
        round,
        state,
        input["tokens"].as_i64(),
        &input["usage"],
    )?;
    crate::terminal_peer::record(
        &tx,
        round,
        state,
        input["error"].as_str(),
        input["accepted"] == true,
        now,
    )?;
    // Reconstructing a consumed transcript may yield slightly different
    // text. Do not replace that acknowledged result or create a fresh wake.
    let drift=prior.consumed&&changed&&!consume&&!prior.batch&&tx.query_row(
        "SELECT CASE WHEN json_valid(completion) THEN coalesce(
            json_extract(completion,'$.roundId')=id AND json_extract(completion,'$.state')=?
            AND (length(coalesce(json_extract(completion,'$.result'),''))>0
                 OR length(coalesce(json_extract(completion,'$.error'),''))>0),0) ELSE 0 END FROM rounds WHERE id=?",
        params![state,round],|r|r.get::<_,bool>(0))?;
    let persist =
        consume || prior.batch || (prior.callback && input["callbacks"] == true && !drift);
    if persist && (changed || prior.notification.as_deref() != Some(&id) || !prior.has_payload) {
        tx.execute(
            "UPDATE rounds SET completion=?1,resultVersion=?2,notificationId=?3,
              wakePendingAt=CASE WHEN resultVersion IS ?2 THEN wakePendingAt ELSE NULL END,
              noticeToken=CASE WHEN resultVersion IS ?2 THEN noticeToken ELSE NULL END,
              noticeUntilMs=CASE WHEN resultVersion IS ?2 THEN noticeUntilMs ELSE NULL END,
              notificationError=CASE WHEN resultVersion IS ?2 THEN notificationError ELSE NULL END,
              noticeUrgent=?5,completionState=?6 WHERE id=?4",
            params![
                payload,
                version,
                id,
                round,
                input["urgency"] == "urgent",
                state
            ],
        )?;
    }
    if consume {
        tx.execute("UPDATE rounds SET parentConsumedAt=?1,parentConsumedVersion=?2,wakePendingAt=NULL,noticeToken=NULL,noticeUntilMs=NULL
             WHERE id=?3 AND (parentConsumedAt IS NULL OR parentConsumedVersion IS NOT ?2 OR wakePendingAt IS NOT NULL)",
             params![now,version,round])?;
    }
    // An "each" batch still needs its barrier after the individual wake
    // has been acknowledged. Only the single-round callback can be skipped.
    let route = if consume || !latest || prior.barrier_only {
        "barrier"
    } else if !persist || !prior.callback || prior.already_notified {
        if prior.batch { "barrier" } else { "none" }
    } else {
        "callback"
    };
    let withdrawals = if latest && input["withdraw"] == true {
        Some(withdraw(&tx, task)?)
    } else {
        None
    };
    tx.commit()?;
    Ok(
        json!({"route":route,"withdrawals":withdrawals,"status":"committed","version":version,"id":id,"latest":latest,"released":released,
        "consumed":consume,"coalesced":consume&&prior.pending,"persisted":persist,"changed":persist&&changed,
        "previousId":prior.notification.filter(|old|persist&&old!=&id)}),
    )
}
