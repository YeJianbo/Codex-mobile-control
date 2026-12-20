//! AGY desktop tool labels and MCP object helpers.

use serde_json::{Map, Value};
use super::*;

pub(super) fn agy_param_target(params: Option<&Map<String, Value>>) -> String {
    let Some(map) = params else {
        return String::new();
    };
    let summary = compact_line_value(
        pick_nullish(map, &["toolSummary", "Description", "focus", "Prompt"]),
        60,
    );
    let has_path_or_command = [
        "Path",
        "TargetFile",
        "AbsolutePath",
        "file_path",
        "filePath",
        "path",
        "CommandLine",
        "command",
    ]
    .iter()
    .any(|key| js_truthy(map.get(*key)));
    if !summary.is_empty() && !has_path_or_command {
        return summary;
    }
    if let Some(Value::String(text)) = map.get("toolSummary") {
        if !trim_js(text).is_empty() {
            return compact_line_str(text, 60);
        }
    }
    if let Some(Value::String(text)) = map.get("focus") {
        if !trim_js(text).is_empty() {
            return compact_line_str(text, 60);
        }
    }
    if let Some(Value::String(raw_path)) = pick_nullish(
        map,
        &[
            "TargetFile",
            "AbsolutePath",
            "Path",
            "file_path",
            "filePath",
            "path",
            "DirectoryPath",
            "SearchPath",
            "SearchDirectory",
        ],
    ) {
        let trimmed = trim_js(raw_path);
        if !trimmed.is_empty() {
            let stripped = trimmed.trim_end_matches(['/', '\\']);
            let base = stripped.rsplit(['/', '\\']).next().unwrap_or("");
            let base = if base.is_empty() { trimmed } else { base };
            let start = js_number(pick_nullish(map, &["StartLine", "start_line"]));
            if start.is_finite() && start > 0.0 {
                let end = js_number(pick_nullish(map, &["EndLine", "end_line"]));
                let start_text = js_number_string(start);
                if end.is_finite() && end >= start {
                    return format!("{base}#L{start_text}-{}", js_number_string(end));
                }
                return format!("{base}#L{start_text}");
            }
            return base.to_owned();
        }
    }
    compact_line_value(
        pick_nullish(
            map,
            &[
                "CommandLine",
                "command",
                "cmd",
                "Query",
                "query",
                "Pattern",
                "pattern",
                "Role",
                "Name",
                "Url",
                "url",
            ],
        ),
        60,
    )
}

pub(super) fn agy_tool_label(name: &str) -> String {
    let label = match name {
        "write_to_file" | "write_file" => Some("写入文件"),
        "replace_file_content" => Some("修改文件"),
        "multi_replace_file_content" => Some("批量修改文件"),
        "edit_file" | "sed_file" => Some("编辑文件"),
        "run_command" => Some("运行命令"),
        "grep_search" => Some("搜索代码"),
        "list_dir" => Some("列出目录"),
        "find_by_name" => Some("查找文件"),
        "view_file" => Some("查看文件"),
        "read_file" => Some("读取文件"),
        "view_file_outline" => Some("查看大纲"),
        "view_code_item" => Some("查看符号"),
        "read_url_content" => Some("读取网页"),
        "search_web" => Some("搜索网页"),
        "open_browser_url" => Some("打开网页"),
        "execute_browser_javascript" => Some("执行浏览器脚本"),
        "capture_browser_screenshot" => Some("浏览器截图"),
        "generate_image" => Some("生成图片"),
        "notebook_edit" => Some("编辑笔记本"),
        "manage_task" => Some("管理任务"),
        "update_steps" => Some("更新任务"),
        "update_focus" => Some("切换焦点"),
        "invoke_subagent" => Some("调用子代理"),
        "manage_subagents" => Some("管理子代理"),
        "define_subagent" => Some("定义子代理"),
        "send_message" => Some("发送消息"),
        "schedule" => Some("定时任务"),
        "call_mcp_tool" => Some("调用 MCP 工具"),
        "ask_question" | "ask_user" => Some("向你提问"),
        "ask_permission" | "ask_custom_permission" => Some("请求权限"),
        "finish" => Some("收尾"),
        _ => None,
    };
    if let Some(label) = label {
        return label.to_owned();
    }
    if name.starts_with("browser_") {
        return "浏览器操作".to_owned();
    }
    if name.ends_with("_subagent") || name == "define_subagent" {
        return "子代理".to_owned();
    }
    name.to_owned()
}

pub(super) fn agy_verbal_action(verb: &str, tool_name: &str) -> String {
    let trimmed = trim_js(verb);
    let key = trimmed.to_lowercase();
    let action = match key.as_str() {
        "ran" => Some("运行"),
        "running" => Some("正在运行"),
        "analyzed" => Some("分析"),
        "analyzing" => Some("正在分析"),
        "edited" => Some("编辑"),
        "editing" => Some("正在编辑"),
        "created" => Some("新建"),
        "wrote" => Some("写入"),
        "writing" => Some("正在写入"),
        "started" => Some("启动"),
        "starting" => Some("正在启动"),
        "found" => Some("查找"),
        "finding" => Some("正在查找"),
        "defined" => Some("定义"),
        "searched" => Some("搜索"),
        "searching" => Some("正在搜索"),
        "listed" => Some("列出"),
        "listing" => Some("正在列出"),
        "checked task" => Some("检查任务"),
        "killing task" => Some("终止任务"),
        "checked" => Some("检查"),
        "killed" => Some("终止"),
        "sent" => Some("发送"),
        "scheduled" => Some("定时"),
        "asked" => Some("提问"),
        "viewed" => Some("查看"),
        "read" => Some("读取"),
        _ => None,
    };
    if !key.is_empty() {
        if let Some(action) = action {
            return action.to_owned();
        }
    }
    let label = agy_tool_label(tool_name);
    if !label.is_empty() {
        return label;
    }
    if !trimmed.is_empty() {
        return trimmed.to_owned();
    }
    "执行工具".to_owned()
}

pub(super) fn edited_file_paths(name: &str, input: Option<&Map<String, Value>>) -> Vec<String> {
    let field = match name {
        "Write" | "Edit" | "MultiEdit" | "write" | "search_replace" => Some("file_path"),
        "NotebookEdit" => Some("notebook_path"),
        "edit_file" | "write_file" => Some("Path"),
        "write_to_file" | "replace_file_content" | "multi_replace_file_content" | "sed_file" => {
            Some("TargetFile")
        }
        _ => None,
    };
    let Some(field) = field else {
        return Vec::new();
    };
    match input.and_then(|map| map.get(field)) {
        Some(Value::String(value)) if !trim_js(value).is_empty() => vec![value.clone()],
        _ => Vec::new(),
    }
}

pub(super) fn push_unique_strings(target: &mut Vec<String>, values: Vec<String>) {
    for value in values {
        if !value.is_empty() && !target.iter().any(|item| item == &value) {
            target.push(value);
        }
    }
}

pub(super) fn mcp_object(value: Option<&Value>) -> Value {
    let Some(value) = value else {
        return Value::Object(Map::new());
    };
    match value {
        Value::String(text) => serde_json::from_str::<Value>(text)
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| Value::Object(Map::new())),
        Value::Object(map) => Value::Object(map.clone()),
        _ => Value::Object(Map::new()),
    }
}

pub(super) struct McpCall {
    pub(super) tool_name: Option<String>,
    pub(super) args: Value,
}
