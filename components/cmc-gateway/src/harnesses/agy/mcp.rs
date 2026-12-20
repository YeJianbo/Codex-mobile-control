//! AGY desktop MCP call titles.

use serde_json::{Map, Value};
use super::*;

pub(super) fn mcp_string(map: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(Value::String(value)) = map.get(*key) {
            let trimmed = trim_js(value);
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

pub(super) fn unpack_call_mcp_tool(params: Option<&Map<String, Value>>) -> McpCall {
    let outer = match params {
        Some(map) => map.clone(),
        None => Map::new(),
    };
    let tool_name = mcp_string(&outer, &["ToolName", "toolName", "tool_name"]);
    let args_value = pick_nullish(&outer, &["Arguments", "arguments", "args"]);
    let args = mcp_object(args_value);
    McpCall { tool_name, args }
}

pub(super) fn mcp_subagent_tool(name: &str) -> bool {
    let key = name.to_lowercase();
    key.starts_with("cross_harness_")
        || key == "send_peer_message"
        || key == "peer_send"
        || key.ends_with("_subagent")
}

pub(super) fn mcp_model_short(value: Option<&Value>) -> String {
    let Some(Value::String(model)) = value else {
        return String::new();
    };
    let trimmed = trim_js(model);
    if trimmed.is_empty() {
        return String::new();
    }
    let short = trimmed.rsplit("::").next().unwrap_or("");
    if short.contains("ember") {
        return "ember".to_owned();
    }
    if short.contains("ecnu-max") {
        return "ecnu-max".to_owned();
    }
    compact_line_str(short, 60)
}

pub(super) fn mcp_inner_target(args: Option<&Map<String, Value>>) -> String {
    let known = agy_param_target(args);
    if !known.is_empty() {
        return known;
    }
    if let Some(map) = args {
        for key in [
            "targetTaskId",
            "taskId",
            "target",
            "text",
            "prompt",
            "model",
            "role",
        ] {
            if let Some(Value::String(value)) = map.get(key) {
                if !trim_js(value).is_empty() {
                    return compact_line_str(value, 60);
                }
            }
        }
    }
    String::new()
}

pub(super) fn mcp_tool_title(call: &McpCall) -> String {
    let tool_name = call.tool_name.as_deref().unwrap_or("");
    if tool_name.is_empty() {
        return "调用 MCP 工具".to_owned();
    }
    let args = call.args.as_object();
    let target = if tool_name == "cross_harness_start" {
        let mut target = mcp_model_short(args.and_then(|map| map.get("model")));
        if target.is_empty() {
            target = compact_line_value(args.and_then(|map| map.get("role")), 60);
        }
        if target.is_empty() {
            target = compact_line_value(args.and_then(|map| map.get("text")), 60);
        }
        if target.is_empty() {
            target = mcp_inner_target(args);
        }
        target
    } else {
        mcp_inner_target(args)
    };
    let action = match tool_name {
        "cross_harness_start" => "派发子代理",
        "cross_harness_wait" => "等待子代理返回",
        "cross_harness_status" => "查看子代理进度",
        "cross_harness_view" => "查看子代理面板",
        "cross_harness_followup" => "向子代理追问",
        "cross_harness_stop" => "停止子代理",
        "cross_harness_models" => "查询可用子代理模型",
        "cross_harness_roles" => "查询子代理角色",
        "cross_harness_approval" => "处理子代理审批",
        "cross_harness_peer_send" | "send_peer_message" => "向其他代理发送消息",
        "cross_harness_peer_history" => "读取代理消息记录",
        "read_handoff" => "读取交接工件",
        "cross_harness_peers" => "查找可通信代理",
        "discover_agents" => "发现可用代理",
        _ => "",
    };
    let action = if action.is_empty() {
        format!("MCP · {tool_name}")
    } else {
        action.to_owned()
    };
    if target.is_empty() {
        action
    } else {
        format!("{action} · {target}")
    }
}

pub(super) fn agy_format_tool_title(
    tool_name: &str,
    verb: &str,
    summary: &str,
    target: &str,
    params: Option<&Map<String, Value>>,
) -> String {
    if tool_name == "call_mcp_tool" {
        let unpacked = unpack_call_mcp_tool(params);
        if let Some(name) = unpacked.tool_name.as_deref() {
            if !name.is_empty() {
                let base = mcp_tool_title(&unpacked);
                let mut extra = compact_line_str(summary, 60);
                if extra.is_empty() {
                    extra = compact_line_str(target, 60);
                }
                if !extra.is_empty() && !base.contains(extra.as_str()) {
                    return format!("{base} · {extra}");
                }
                return base;
            }
        }
    }
    let action = if !verb.is_empty() {
        agy_verbal_action(verb, tool_name)
    } else {
        agy_tool_label(tool_name)
    };
    let mut detail = compact_line_str(summary, 60);
    if detail.is_empty() {
        detail = compact_line_str(target, 60);
    }
    if detail.is_empty() {
        detail = agy_param_target(params);
    }
    if detail.is_empty() {
        return action;
    }
    if detail == action {
        action
    } else {
        format!("{action} · {detail}")
    }
}
