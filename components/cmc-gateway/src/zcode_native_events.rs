//! ZCode native transcript reads (`action:"native_events"`).
//!
//! Input: `{file, sessionId, status, window?, knownFingerprint?, threadId?, eventIds?, recentSearch?}`.
//! With `recentSearch:true` on a converted read, only `user.message` /
//! `message.delta` events stream back (last 200), so tool bodies never
//! cross the pipe. When a `deferred`/`deferredWorkflow` sidecar is present,
//! the caller applies the same projection after splicing those few items so
//! the retained 200 keep the JS conversion's original order.
//! With `eventIds` present the read is targeted: only the turns owning the
//! requested parts are converted in this snapshot and only matching `e`
//! events stream back (`targeted:true`); a declined targeted read streams
//! nothing (`declined:true`) so the caller keeps its full-read fallback.
//! Fingerprint, session lookup, window boundary and SQLite reads stay off the
//! gateway loop. Rows stream through `emit` as JSON arrays of `[kind, payload]`
//! (`m` message, `p` part, `t` todo, `wr` workflow run, `we` `[runIndex, workflow
//! event]`). Converted reads stream `e` events plus `deferred` file parts and
//! `deferredWorkflow` payloads that require JS processing, using the same
//! chunk budget. The final reply carries only session metadata, fingerprint,
//! conversion status, unchanged/missing state or an error.
//!
//! With a string `threadId` this module also performs the `zcodeEvents`
//! conversion itself and streams lean `e` events only, so full raw
//! message/part rows never cross the pipe. Conversion is buffer-first:
//! nothing is emitted until the whole snapshot converted, so a snapshot the
//! Rust port cannot prove equivalent to the JS original is declined before
//! the first frame and this same read transaction streams the raw
//! `m`/`p`/`t`/`wr`/`we` rows instead. Remaining whole-snapshot conditions are
//! malformed or null message/part JSON cells, nonstandard date strings
//! the JS `Date` or `Number` coercion would interpret, lone-surrogate or
//! non-finite JSON numbers inside message/part cells, non-string file URL
//! shapes, and ids/times stored as blobs or invalid text. Regular image file
//! parts and `file:` URL attachments travel through `deferred`, while
//! ordinary workflow rows with unrepresentable JSON payload values travel
//! through `deferredWorkflow`; neither replays the transcript. Declining
//! costs no second IPC round trip and cannot drift to a newer snapshot.

use serde_json::{Map, Value};

const CHUNK_LIMIT: usize = 512 * 1024;
const RECOVERY_PREFIX: &str = "cmc-busy-recovery-";
const RECOVERY_PROMPT: &str =
    "继续刚才未完成的任务，从中断处接着执行，保留已完成的操作，不要重复执行。";

pub fn run(
    input: &Value,
    emit: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Result<Value, String> {
    Ok(match run_inner(input, emit) {
        Ok(value) => value,
        Err(message) => {
            let mut out = Map::new();
            out.insert("error".to_string(), Value::String(message));
            Value::Object(out)
        }
    })
}

#[path = "harnesses/zcode/db_read.rs"]
mod db_read;
#[path = "harnesses/zcode/streaming.rs"]
mod streaming;
#[path = "harnesses/zcode/jval.rs"]
mod jval;
#[path = "harnesses/zcode/js_stringify.rs"]
mod js_stringify;
#[path = "harnesses/zcode/message_text.rs"]
mod message_text;
#[path = "harnesses/zcode/sql_convert.rs"]
mod sql_convert;
#[path = "harnesses/zcode/workflow_event.rs"]
mod workflow_event;
#[path = "harnesses/zcode/converter.rs"]
mod converter;
#[path = "harnesses/zcode/run_modes.rs"]
mod run_modes;
#[path = "harnesses/zcode/snapshot.rs"]
mod snapshot;

use db_read::*;
use streaming::*;
use crate::js_value::*;
use jval::*;
use js_stringify::*;
use message_text::*;
use sql_convert::*;
use workflow_event::*;
use converter::*;
use run_modes::*;
use snapshot::*;
