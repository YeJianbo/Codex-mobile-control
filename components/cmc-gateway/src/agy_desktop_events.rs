//! AGY Desktop conversation event projection inside cmc-read.
//!
//! Mirrors the former JS `buildConversationEvents` / background-subagent
//! checks so `readAsync` receives projected GatewayEvents instead of raw
//! decoded trajectory steps. Field presence and stable event ids stay the
//! same as the TS baseline; the synchronous `AgyDesktopSessions.read` path
//! keeps its JS implementation as the fallback.

#[path = "harnesses/agy/events_core.rs"]
mod events_core;
#[path = "harnesses/agy/build_events.rs"]
mod build_events;
#[path = "harnesses/agy/emit_tool.rs"]
mod emit_tool;
#[path = "harnesses/agy/checklist.rs"]
mod checklist;
#[path = "harnesses/agy/tool_labels.rs"]
mod tool_labels;
#[path = "harnesses/agy/mcp.rs"]
mod mcp;
#[path = "harnesses/agy/diff_activity.rs"]
mod diff_activity;

use events_core::*;
use emit_tool::*;
use checklist::*;
use tool_labels::*;
use mcp::*;
use diff_activity::*;
pub(super) use events_core::last_segment_background_active;
pub(super) use build_events::{build_events, build_events_selected, build_recent_search_events};
