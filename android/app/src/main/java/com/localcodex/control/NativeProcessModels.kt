// SPDX-License-Identifier: MIT AND Apache-2.0
//
// Portions of this file are ported from:
// 1. DeepSeek Harness (MIT License, Copyright (c) 2026 DeepSeek)
//    Upstream: deepseek-ai/deepseek-harness @ commit fcc0ad462172522aaf5c93a7b2e01f6b9f0b0159
//    Source files:
//      packages/client/ui-tool/src/client/tool/models/tool-call-model.ts
//      packages/client/ui-tool/src/client/tool/models/terminal-card-model.ts
//      packages/client/ui-chat/src/client/reasoning-text.ts
//      packages/client/ui-chat/src/client/chat/step-process.ts
//
// 2. ZCode (Apache-2.0 License, Copyright (c) 2026 Zai Org)
//    Upstream: zai-org/ZCode @ commit c5904686ea8341826b3affe5d993d06a134fa779
//    Source files:
//      packages/ui/src/ToolCallBlocks/resolveRenderer.ts
//      packages/ui/src/ToolCallBlocks/toolResultDisplay.ts
//      packages/ui/src/ToolCallBlocks/ToolLayout.tsx
//      packages/ui/src/ToolCallBlocks/ToolCallBody.tsx
//      packages/ui/src/ToolCallBlocks/renderers/{execute,edit,agent,ask-question,create-workflow,EditInlineDiffContent}.tsx
//
// Adapted for Codex Mobile Control Android intermediate process presentation.

package com.localcodex.control

import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener

/** Tool-call row variants ported from DSH tool-call-model.ts and ZCode resolveRenderer.ts. */
internal enum class NativeToolVariant {
    BASH,
    READ,
    SEARCH,
    WRITE,
    EDIT,
    CODE,
    AGENT,
    ASK,
    PLAN,
    WORKFLOW,
    COMPACTION,
    OTHERS
}

/** Lifecycle state of a tool activity row. */
internal enum class NativeToolLifecycle {
    PREPARING,
    RUNNING,
    OK,
    ERROR,
    STOPPED,
    UNKNOWN
}

/** Structured model representing a tool call or intermediate activity item. */
internal data class NativeParsedToolCall(
    val variant: NativeToolVariant,
    val state: NativeToolLifecycle,
    val semanticTitle: String,
    val summary: String,
    val command: String = "",
    val cwd: String = "",
    val input: String = "",
    val output: String = "",
    val error: String = "",
    val exitCode: Int? = null,
    val durationSeconds: Long? = null,
    val durationMs: Long? = null,
    val filePath: String? = null,
    val fileTargets: List<String> = emptyList(),
    val subagent: Boolean = false,
    val isChange: Boolean = false,
)

// DSH TOOL_VARIANTS & ZCode tool families mapping
private val BASH_TOOLS = setOf(
    "bash", "pwsh", "powershell", "terminal", "exec", "exec_command", "execute", "run_command", "run_terminal_cmd", "shell", "sh", "cmd", "运行命令", "执行命令"
)
private val READ_TOOLS = setOf(
    "read", "read_file", "view_file", "view_file_outline", "view_code_item", "read_text_file", "read_image", "view_image", "imageview", "web_fetch", "cat", "fetch", "read_url_content", "读取文件", "查看文件", "查看图片", "抓取网页",
    "cordis_package_inspect", "cordis_runtime_inspect", "read_session_context"
)
private val SEARCH_TOOLS = setOf(
    "web_search", "grep", "glob", "search", "find", "toolsearch", "localtoolsearch", "explore",
    "session_event_search", "session_search", "grep_search", "search_files", "file_search", "find_by_name", "list_dir", "list_directory", "ls", "搜索代码"
)
private val WRITE_TOOLS = setOf(
    "write", "write_file", "write_to_file", "save_file", "create_file", "写入文件"
)
private val EDIT_TOOLS = setOf(
    "edit", "edit_file", "apply_patch", "applypatch", "patch", "filechange", "replace_file_content", "multi_replace_file_content", "sed_file", "编辑文件", "修改文件", "批量修改文件", "应用补丁"
)
private val CODE_TOOLS = setOf(
    "run_code", "eval", "node_repl", "repl", "python"
)
private val AGENT_TOOLS = setOf(
    "agent", "subagent", "subagent_fork", "spawn_teammate", "list_agents", "send_message",
    "interrupt_agent", "wait_agent", "respond_to_coordinator", "escalate", "spawn_agent", "cross_harness_start", "cross_harness_followup", "cross_harness_wait", "cross_harness_status", "cross_harness_stop", "taskoutput", "taskstop", "sendmessage", "子代理"
)
private val ASK_TOOLS = setOf(
    "ask_user_question", "askuserquestion", "ask_question", "question", "request_user_input", "询问用户"
)
private val PLAN_TOOLS = setOf(
    "todo_write", "todowrite", "todo", "write_todos", "update_plan", "update_steps", "plan_guidance", "create_goal", "get_goal", "update_goal", "计划", "更新计划", "任务清单", "目标管理"
)
private val WORKFLOW_TOOLS = setOf(
    "workflow", "create_workflow", "create-workflow", "save_workflow", "save-workflow",
    "get_workflow_run", "list_workflow_runs", "eval_workflow_snippet", "resume_workflow_run",
    "submit_result", "resolve_workflow_question"
)

private fun nativeShellFromToken(token: String): String? {
    val clean = token.trim().trim('"', '\'').replace(Regex("\\\\+")) { "\\" }
    if (clean.isBlank()) return null
    val leaf = clean.substringAfterLast('/').substringAfterLast('\\').lowercase()
    return when (leaf) {
        "powershell", "powershell.exe" -> "PowerShell"
        "pwsh", "pwsh.exe" -> "PowerShell"
        "bash", "bash.exe" -> "Bash"
        "sh", "sh.exe" -> "Shell"
        "cmd", "cmd.exe" -> "CMD"
        "zsh", "zsh.exe" -> "Zsh"
        "fish", "fish.exe" -> "Fish"
        else -> null
    }
}

private const val MAX_SHELL_SNIFF_CHARS = 8192

private fun nativeCommandShellTitle(raw: String): String? {
    val trimmed = raw.trim()
    if (trimmed.isBlank()) return null
    val bounded = if (trimmed.length > MAX_SHELL_SNIFF_CHARS) trimmed.substring(0, MAX_SHELL_SNIFF_CHARS) else trimmed
    var text = bounded.replace("\\\"", "\"").replace("\\'", "'").replace(Regex("\\\\+")) { "\\" }.trimStart()
    if (text.isBlank()) return null
    val firstToken: String
    val rest: String
    if (text.startsWith('"') || text.startsWith('\'')) {
        val quote = text[0]
        val close = text.indexOf(quote, 1)
        val inner = if (close > 0) text.substring(1, close) else text.substring(1)
        val trimmedInner = inner.trim()
        // A full command line can itself be quoted inside an outer wrapper; resolve its launcher token directly.
        if (close > 0) {
            nativeShellFromToken(trimmedInner)?.let { return it }
            val exeInInner = Regex("^(?:[A-Za-z]:[\\\\/]|/|\\\\\\\\)[^\\r\\n]*?\\.(?:exe|cmd|bat|ps1)(?=$|[\\s\"'])", RegexOption.IGNORE_CASE).find(trimmedInner)?.value
            if (exeInInner != null) return nativeShellFromToken(exeInInner)
            val innerParts = trimmedInner.split(Regex("\\s+"), limit = 2)
            nativeShellFromToken(innerParts[0])?.let { return it }
        }
        firstToken = trimmedInner.takeWhile { !it.isWhitespace() }
        rest = if (close > 0) text.substring(close + 1).trimStart() else ""
    } else {
        val exeMatch = Regex("^(?:[A-Za-z]:[\\\\/]|/|\\\\\\\\)[^\\r\\n]*?\\.(?:exe|cmd|bat|ps1)(?=$|[\\s\"'])", RegexOption.IGNORE_CASE).find(text)
        if (exeMatch != null) {
            firstToken = exeMatch.value
            rest = text.substring(exeMatch.range.last + 1).trimStart()
        } else {
            val idx = text.indexOfFirst { it.isWhitespace() }
            if (idx >= 0) {
                firstToken = text.substring(0, idx)
                rest = text.substring(idx + 1).trimStart()
            } else {
                firstToken = text
                rest = ""
            }
        }
    }
    nativeShellFromToken(firstToken)?.let { return it }
    val leaf = firstToken.trim('"', '\'').substringAfterLast('/').substringAfterLast('\\').lowercase()
    if ((leaf == "env" || leaf == "env.exe") && rest.isNotBlank()) {
        val tokens = rest.split(Regex("\\s+")).iterator()
        while (tokens.hasNext()) {
            val next = tokens.next()
            if (next.isBlank()) continue
            if (next == "--" || next == "-S" || next == "-i") continue
            if (next == "-u" && tokens.hasNext()) { tokens.next(); continue }
            if (next.startsWith("-") || next.contains('=')) continue
            return nativeCommandShellTitle(next)
        }
    }
    return null
}

/** Reads a JSON string token starting at `startQuote` (`"`), decoding standard RFC 8259 escapes without altering literal backslashes. */
private fun readJsonStringToken(src: String, startQuote: Int, maxLen: Int = Int.MAX_VALUE): Pair<String, Int> {
    val sb = StringBuilder()
    var i = startQuote + 1
    while (i < src.length) {
        val ch = src[i++]
        if (ch == '"') return sb.toString() to i
        if (ch == '\\' && i < src.length) {
            val esc = src[i++]
            val decoded: Char? = when (esc) {
                '"' -> '"'
                '\\' -> '\\'
                '/' -> '/'
                'b' -> '\b'
                'f' -> '\u000C'
                'n' -> '\n'
                'r' -> '\r'
                't' -> '\t'
                'u' -> {
                    if (i + 4 <= src.length) {
                        val hex = src.substring(i, i + 4)
                        val code = hex.toIntOrNull(16)
                        if (code != null) {
                            i += 4
                            code.toChar()
                        } else null
                    } else null
                }
                else -> esc
            }
            if (decoded != null && sb.length < maxLen) sb.append(decoded)
        } else if (sb.length < maxLen) {
            sb.append(ch)
        }
    }
    return sb.toString() to i
}

/** Parses a JSON object, also unwrapping one layer of JSON-encoded string envelope when present. */
internal fun nativeParseJsonObject(raw: String): JSONObject? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    if (trimmed.startsWith("{")) {
        runCatching { return JSONObject(trimmed) }
    }
    if (trimmed.startsWith("\"")) {
        val unwrapped = runCatching { JSONTokener(trimmed).nextValue() as? String }.getOrNull()?.trim()
        if (!unwrapped.isNullOrEmpty() && unwrapped.startsWith("{")) {
            runCatching { return JSONObject(unwrapped) }
        }
    }
    return null
}

private fun skipJsonWs(src: String, start: Int): Int {
    var i = start
    while (i < src.length && src[i].isWhitespace()) i++
    return i
}

private fun skipJsonValue(src: String, start: Int): Int {
    var i = skipJsonWs(src, start)
    if (i >= src.length) return i
    val ch = src[i]
    if (ch == '"') return readJsonStringToken(src, i).second
    if (ch == '{' || ch == '[') {
        var depth = 0
        while (i < src.length) {
            val c = src[i++]
            if (c == '"') {
                i = readJsonStringToken(src, i - 1).second
            } else if (c == '{' || c == '[') {
                depth++
            } else if (c == '}' || c == ']') {
                depth--
                if (depth <= 0) return i
            }
        }
        return i
    }
    while (i < src.length && src[i] !in charArrayOf(',', '}', ']')) i++
    return i
}

/** Extracts a top-level string field even from truncated streaming JSON without corrupting backslashes. */
private fun extractPartialJsonStringField(raw: String, keys: Set<String>): String? {
    val src = raw.trimStart()
    if (!src.startsWith("{")) return null
    var i = skipJsonWs(src, 1)
    while (i < src.length) {
        i = skipJsonWs(src, i)
        if (i >= src.length || src[i] == '}') break
        if (src[i] == ',') { i++; continue }
        if (src[i] != '"') { i++; continue }
        val (key, afterKey) = readJsonStringToken(src, i)
        i = skipJsonWs(src, afterKey)
        if (i >= src.length || src[i] != ':') break
        i = skipJsonWs(src, i + 1)
        if (i >= src.length) break
        if (src[i] == '"') {
            val (value, afterVal) = readJsonStringToken(src, i)
            i = afterVal
            if (key in keys && value.isNotBlank()) return value
        } else {
            i = skipJsonValue(src, i)
        }
    }
    return null
}

/** Extracts an identifiable shell display name from tool metadata or launcher command without misclassifying ordinary tools. */
internal fun nativeShellTitle(vararg candidates: String): String? {
    fun unescapeJsonFragment(value: String): String =
        value.replace("\\\"", "\"").replace("\\'", "'").replace("\\\\", "\\")

    fun readJsonString(src: String, startQuote: Int): Pair<String, Int> =
        readJsonStringToken(src, startQuote, maxLen = 2048)

    fun skipWs(src: String, start: Int): Int = skipJsonWs(src, start)

    fun skipValue(src: String, start: Int): Int = skipJsonValue(src, start)

    fun sniffJsonTopLevel(jsonPrefix: String, allowNestedFirstObject: Boolean = true): String? {
        val src = jsonPrefix.trimStart()
        if (!src.startsWith("{")) return null
        var i = skipWs(src, 1)
        var fallbackShell: String? = null
        val cmdKeys = setOf("command", "cmd", "commandline", "script", "executable", "program")
        while (i < src.length) {
            i = skipWs(src, i)
            if (i >= src.length || src[i] == '}') break
            if (src[i] == ',') { i++; continue }
            if (src[i] != '"') { i++; continue }
            val (key, afterKey) = readJsonString(src, i)
            i = skipWs(src, afterKey)
            if (i >= src.length || src[i] != ':') break
            i = skipWs(src, i + 1)
            if (i >= src.length) break
            val keyLower = key.lowercase()
            if (src[i] == '"') {
                val (value, afterVal) = readJsonString(src, i)
                i = afterVal
                if (keyLower == "shell" && value.isNotBlank()) {
                    nativeCommandShellTitle(value)?.let { return it }
                } else if (keyLower in cmdKeys && value.isNotBlank() && fallbackShell == null) {
                    fallbackShell = nativeCommandShellTitle(value)
                }
            } else if (allowNestedFirstObject && keyLower == "parsed_cmd" && src[i] == '[') {
                val elemStart = skipWs(src, i + 1)
                if (elemStart < src.length && src[elemStart] == '"' && fallbackShell == null) {
                    val (firstStr, _) = readJsonString(src, elemStart)
                    if (firstStr.isNotBlank()) fallbackShell = nativeCommandShellTitle(firstStr)
                } else if (elemStart < src.length && src[elemStart] == '{' && fallbackShell == null) {
                    fallbackShell = sniffJsonTopLevel(src.substring(elemStart), allowNestedFirstObject = false)
                }
                i = skipValue(src, i)
            } else {
                i = skipValue(src, i)
            }
        }
        return fallbackShell
    }

    for (candidate in candidates) {
        val trimmed = candidate.trim()
        if (trimmed.isBlank()) continue
        val bounded = if (trimmed.length > MAX_SHELL_SNIFF_CHARS) trimmed.substring(0, MAX_SHELL_SNIFF_CHARS) else trimmed
        if (bounded.startsWith("{")) {
            sniffJsonTopLevel(bounded)?.let { return it }
            // Fallback for truncated streaming fragments whose closing brace/quote is missing mid-value
            Regex("\"shell\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"", RegexOption.IGNORE_CASE).find(bounded)?.groupValues?.get(1)?.let { rawShell ->
                nativeCommandShellTitle(unescapeJsonFragment(rawShell))?.let { return it }
            }
            continue
        }
        nativeCommandShellTitle(bounded)?.let { return it }
    }
    return null
}

/** Classifies an event/tool into its presentation variant. */
internal fun nativeClassifyTool(title: String, command: String, type: String, toolName:String=""): NativeToolVariant {
    if (type == "reasoning.summary") return NativeToolVariant.OTHERS
    if (type == "plan.updated") return NativeToolVariant.PLAN
    if (type == "context.compaction") return NativeToolVariant.COMPACTION
    if (type == "file.changed" || type == "diff.updated") return NativeToolVariant.EDIT
    if (type == "workflow.progress") return NativeToolVariant.WORKFLOW

    val norm = toolName.ifBlank{title.substringBefore('·')}.trim().substringAfterLast("__").substringAfterLast('.').lowercase().replace('-', '_').replace(' ', '_')

    return when {
        norm in BASH_TOOLS -> NativeToolVariant.BASH
        norm in READ_TOOLS -> NativeToolVariant.READ
        norm in SEARCH_TOOLS -> NativeToolVariant.SEARCH
        norm in WRITE_TOOLS -> NativeToolVariant.WRITE
        norm in EDIT_TOOLS -> NativeToolVariant.EDIT
        norm in CODE_TOOLS -> NativeToolVariant.CODE
        norm in AGENT_TOOLS || norm.endsWith("_subagent") -> NativeToolVariant.AGENT
        norm in ASK_TOOLS -> NativeToolVariant.ASK
        norm in PLAN_TOOLS -> NativeToolVariant.PLAN
        norm in WORKFLOW_TOOLS || norm=="工作流" -> NativeToolVariant.WORKFLOW
        nativeShellTitle(toolName, title, command) != null -> NativeToolVariant.BASH
        command.trimStart().startsWith("*** Begin Patch") -> NativeToolVariant.EDIT
        Regex("^[\"']?[A-Za-z]:[\\\\/]").containsMatchIn(title.trimStart()) ||
            Regex("^[\"']?[A-Za-z]:[\\\\/]").containsMatchIn(command.trimStart()) -> NativeToolVariant.BASH
        else -> NativeToolVariant.OTHERS
    }
}

/** Localized semantic title for tool variants (ported from DSH VARIANT_TITLE_KEYS & TOOL_TITLE_KEYS). */
internal fun nativeToolSemanticTitle(variant: NativeToolVariant, rawTitle: String, vararg extra: String): String {
    val norm = rawTitle.trim().lowercase().replace('-', '_').replace(' ', '_')
    if (norm == "apply_patch") return "应用补丁"
    if (norm == "update_focus") return "更新进度"
    if (norm == "update_steps") return "更新计划"
    if (norm == "read_image" || norm.contains("view_image")) return "查看图片"
    if (norm == "view_file_outline") return "文件大纲"
    if (norm == "view_code_item") return "代码定义"
    if (norm == "web_fetch") return "抓取网页"
    if (norm == "web_search") return "网络搜索"
    if (norm == "grep" || norm == "grep_search") return "代码搜索"
    if (norm == "glob" || norm == "find_by_name") return "查找文件"
    if (norm == "list_dir" || norm == "list_directory") return "列出目录"
    if (norm == "todo_write" || norm == "todo") return "任务清单"
    if (norm in ASK_TOOLS) return "询问用户"
    if (norm.contains("goal")) return "目标管理"
    if (norm in AGENT_TOOLS || norm.contains("subagent")) return "子代理"
    if (norm in WORKFLOW_TOOLS) return "工作流"

    if (variant == NativeToolVariant.BASH || variant == NativeToolVariant.OTHERS) {
        nativeShellTitle(rawTitle, *extra)?.let { return it }
    }

    return when (variant) {
        NativeToolVariant.BASH -> "运行命令"
        NativeToolVariant.READ -> "读取文件"
        NativeToolVariant.SEARCH -> "搜索文件"
        NativeToolVariant.WRITE -> "写入文件"
        NativeToolVariant.EDIT -> "编辑文件"
        NativeToolVariant.CODE -> "执行代码"
        NativeToolVariant.AGENT -> "子代理"
        NativeToolVariant.ASK -> "询问用户"
        NativeToolVariant.PLAN -> "更新计划"
        NativeToolVariant.WORKFLOW -> "工作流"
        NativeToolVariant.COMPACTION -> "压缩上下文"
        NativeToolVariant.OTHERS -> {
            if (Regex("^[\"']?[A-Za-z]:[\\\\/]").containsMatchIn(rawTitle.trimStart())) "运行命令"
            else {
                val label = nativeActivityLabel(rawTitle)
                if (label.isBlank() || label in setOf("输出", "执行完成", "tool", "call")) "工具调用" else label
            }
        }
    }
}

/** Returns the corresponding Lucide icon resource ID. */
internal fun nativeToolIconRes(variant: NativeToolVariant, type: String): Int {
    if (type == "reasoning.summary") return R.drawable.ic_lucide_lightbulb
    if (type == "file.changed" || type == "diff.updated") return R.drawable.ic_lucide_file_diff
    if (type == "context.compaction") return R.drawable.ic_lucide_minimize_2
    if (type == "plan.updated") return R.drawable.ic_lucide_list_todo
    if (type == "workflow.progress") return R.drawable.ic_lucide_git_branch

    return when (variant) {
        NativeToolVariant.BASH -> R.drawable.ic_lucide_terminal
        NativeToolVariant.READ -> R.drawable.ic_lucide_file_text
        NativeToolVariant.SEARCH -> R.drawable.ic_lucide_search
        NativeToolVariant.WRITE, NativeToolVariant.EDIT -> R.drawable.ic_lucide_file_diff
        NativeToolVariant.CODE -> R.drawable.ic_lucide_terminal
        NativeToolVariant.AGENT -> R.drawable.ic_lucide_bot
        NativeToolVariant.ASK -> R.drawable.ic_lucide_circle_question_mark
        NativeToolVariant.PLAN -> R.drawable.ic_lucide_list_todo
        NativeToolVariant.WORKFLOW -> R.drawable.ic_lucide_git_branch
        NativeToolVariant.COMPACTION -> R.drawable.ic_lucide_minimize_2
        NativeToolVariant.OTHERS -> R.drawable.ic_lucide_terminal
    }
}

/** Derives a concise one-line summary (ported from DSH deriveSummary and ZCode fileSummaryHeuristics). */
internal fun nativeDeriveToolSummary(
    variant: NativeToolVariant,
    command: String,
    text: String,
    detailsJson: String,
    files: List<String> = emptyList(),
): String {
    if (files.isNotEmpty()) {
        return files.first().replace('\\', '/')
    }
    val parsedDetails = if (detailsJson.isNotBlank()) runCatching { JSONObject(detailsJson) }.getOrNull() else null

    fun firstLine(s: String) = s.trim().lineSequence().firstOrNull().orEmpty().trim()

    // 1. Check details object
    if (parsedDetails != null) {
        val keys = when (variant) {
            NativeToolVariant.BASH -> listOf("command", "description")
            NativeToolVariant.READ, NativeToolVariant.WRITE, NativeToolVariant.EDIT -> listOf("path", "file_path", "filePath", "url")
            NativeToolVariant.SEARCH -> listOf("query", "pattern", "queries", "url")
            NativeToolVariant.CODE -> listOf("description", "code")
            NativeToolVariant.AGENT -> listOf("role", "name", "prompt", "description")
            NativeToolVariant.ASK -> listOf("question", "title")
            NativeToolVariant.PLAN -> listOf("goal", "objective", "step", "title")
            NativeToolVariant.WORKFLOW -> listOf("name", "workflowName", "node", "phase")
            else -> listOf("summary", "description", "title", "name", "path", "command")
        }
        for (key in keys) {
            val v = parsedDetails.opt(key)
            if (v is String && v.isNotBlank()) return firstLine(v)
            if (v is org.json.JSONArray && v.length() > 0) {
                val first = v.opt(0)?.toString().orEmpty()
                if (first.isNotBlank()) return firstLine(first)
            }
        }
    }

    // 2. Fall back to command or text
    if (command.isNotBlank()) {
        val cmdFirst = firstLine(command)
        if (cmdFirst.isNotBlank() && !cmdFirst.startsWith("*** Begin Patch")) return cmdFirst
    }

    // 3. File path from patch
    if (command.contains("*** Update File:") || command.contains("*** Add File:")) {
        val match = Regex("\\*\\*\\* (?:Update|Add|Delete) File:\\s*(\\S+)").find(command)
        if (match != null) return match.groupValues[1].replace('\\', '/')
    }

    if (text.isNotBlank()) {
        val line = firstLine(text)
        if (line.length <= 80) return line
        return line.take(77) + "…"
    }

    return ""
}

/** Strips `<signature>...</signature>` reasoning tokens ported from DSH reasoningText. */
internal fun nativeReasoningText(text: String): String {
    if (!text.startsWith("<")) return text
    val opening = "<signature>"
    if (opening.startsWith(text)) return ""
    if (!text.startsWith(opening)) return text
    val closing = "</signature>"
    val end = text.indexOf(closing, opening.length)
    if (end == -1) return ""
    var start = end + closing.length
    while (start < text.length) {
        val ch = text[start]
        if (ch == '\n') start++
        else if (ch == '\r' && start + 1 < text.length && text[start + 1] == '\n') start += 2
        else break
    }
    return text.substring(start)
}

internal fun isIsolatedAsciiWordFragment(line: String): Boolean {
    if (line.isEmpty() || line.length > 24) return false
    var hasLetter = false
    for (ch in line) {
        if (ch in 'A'..'Z' || ch in 'a'..'z') hasLetter = true
        else if (ch != '\'' && ch != '-') return false
    }
    return hasLetter
}

private fun joinFragmentedSummaryLines(lines: List<String>, startIndex: Int = 0): String {
    if (startIndex >= lines.size) return ""
    val first = lines[startIndex]
    if (startIndex == lines.lastIndex || !isIsolatedAsciiWordFragment(first)) return first
    val next = lines[startIndex + 1]
    val nextContinuesSentence = next[0] in 'a'..'z' || next[0] in setOf('\'', ',', '.', ';', ':', '?', '!')
    if (!nextContinuesSentence && first.length > 4) return first

    val sb = StringBuilder(first)
    val sentenceEnd = setOf('.', '!', '?', '。', '！', '？', ':', '：')
    var idx = startIndex + 1
    while (idx < lines.size) {
        val part = lines[idx]
        if (part.isNotEmpty()) {
            val noSpaceBefore = part[0] in setOf('\'', ',', '.', ';', ':', '?', '!', ')', ']', '}')
            if (!noSpaceBefore) sb.append(' ')
            sb.append(part)
            val endsSentence = part.last() in sentenceEnd
            if ((endsSentence || !isIsolatedAsciiWordFragment(part)) && sb.length >= 16) {
                // Stop after completing the fragmented sentence or reaching a full phrase,
                // unless the current line itself is still a bare word fragment.
                if (endsSentence || idx + 1 >= lines.size || lines[idx + 1].firstOrNull()?.let { it !in 'a'..'z' && it != '\'' } == true) {
                    break
                }
            }
            if (sb.length >= 160) break
        }
        idx++
    }
    return sb.toString().trim()
}

/** Extracts first line of latest completed paragraph (ported from DSH latestCompletedParagraphFirstLine). */
internal fun nativeReasoningSummary(text: String, running: Boolean = false): String {
    // Keep the trailing newline: it tells the streaming preview a line is complete.
    val clean = nativeReasoningText(text).trimStart()
    if (clean.isBlank()) return ""
    if (!running) {
        val lines = clean.lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.toList()
        return joinFragmentedSummaryLines(lines, 0)
    }
    var summary = ""
    var paragraphStart = 0
    val separator = Regex("\\r?\\n(?:[\\t ]*\\r?\\n)+")
    val matches = separator.findAll(clean).toList()
    var cursor = 0
    while (cursor <= matches.size) {
        val nextMatch = matches.getOrNull(cursor)
        val paragraphEnd = nextMatch?.let { it.range.first + it.value.indexOf('\n') } ?: clean.length
        val newline = clean.indexOf('\n', paragraphStart)
        if (newline != -1 && newline <= paragraphEnd) {
            val candidate = clean.substring(paragraphStart, newline).trim()
            if (candidate.isNotBlank()) {
                val paraLines = clean.substring(paragraphStart, paragraphEnd)
                    .lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.toList()
                val joined = joinFragmentedSummaryLines(paraLines, 0)
                if (joined.isNotBlank() && (!isIsolatedAsciiWordFragment(joined) || joined.length > 4)) {
                    summary = joined
                }
            }
        }
        if (nextMatch == null) break
        paragraphStart = nextMatch.range.last + 1
        cursor++
    }
    return summary
}

/** Formats structured tool execution input & output cleanly without dropping output. */
internal fun nativeFormatToolDetail(parsed: NativeParsedToolCall, fallbackRaw: String): String {
    // If it's a file patch change, keep the exact patch text so diff viewer works
    if (parsed.isChange) {
        if (parsed.input.contains("*** Begin Patch")) return parsed.input
        if (parsed.output.contains("*** Begin Patch")) return parsed.output
        if (fallbackRaw.contains("*** Begin Patch")) return fallbackRaw
    }

    val commandText = parsed.command.ifBlank { parsed.input }
    // If there is no command/input, return raw output or error so single-event summaries remain intact
    if (commandText.isBlank()) {
        if (parsed.error.isNotBlank() && parsed.output.isBlank()) return parsed.error
        if (parsed.output.isNotBlank() && parsed.error.isBlank()) return parsed.output
    }

    val sb = StringBuilder()
    if (commandText.isNotBlank()) {
        if (parsed.variant == NativeToolVariant.BASH) {
            if (parsed.cwd.isNotBlank()) sb.append("[工作目录] ").append(parsed.cwd).append('\n')
            sb.append("$ ").append(commandText)
        } else if (parsed.variant == NativeToolVariant.READ) {
            sb.append("[读取文件] ").append(parsed.filePath?.ifBlank { commandText } ?: commandText)
        } else if (parsed.variant == NativeToolVariant.SEARCH) {
            sb.append("[搜索目标] ").append(commandText)
        } else if (parsed.variant == NativeToolVariant.AGENT) {
            sb.append("[子代理任务] ").append(commandText)
        } else {
            sb.append("[参数/调用]\n").append(commandText)
        }
    }

    // 2. Metadata: Exit code & duration (only if known, not faked)
    val meta = mutableListOf<String>()
    if (parsed.exitCode != null) {
        meta.add("退出码 ${parsed.exitCode}")
    }
    if (parsed.durationSeconds != null && parsed.durationSeconds > 0) {
        meta.add(if (parsed.durationSeconds < 60) "用时 ${parsed.durationSeconds}秒" else "用时 ${parsed.durationSeconds / 60}分 ${parsed.durationSeconds % 60}秒")
    }
    if (meta.isNotEmpty()) {
        if (sb.isNotEmpty()) sb.append("\n")
        sb.append("[").append(meta.joinToString(" · ")).append("]")
    }

    // 3. Error Section
    if (parsed.error.isNotBlank()) {
        if (sb.isNotEmpty()) sb.append("\n\n")
        sb.append("[错误]\n").append(parsed.error)
    }

    // 4. Output Section
    if (parsed.output.isNotBlank()) {
        if (sb.isNotEmpty()) sb.append("\n\n")
        if (parsed.variant == NativeToolVariant.BASH) {
            sb.append("[输出]\n").append(parsed.output)
        } else if (parsed.variant == NativeToolVariant.READ) {
            sb.append("[内容]\n").append(parsed.output)
        } else {
            sb.append("[结果]\n").append(parsed.output)
        }
    }

    if (sb.isBlank()) {
        return fallbackRaw.trim()
    }

    return sb.toString()
}

/** Parses tool events into a structured NativeParsedToolCall across all harnesses. */
internal fun nativeParseToolEvents(
    events:List<ChatEvent>,type:String,rawTitle:String,
):NativeParsedToolCall {
    fun record(value:String)=nativeParseJsonObject(value)
    fun string(value:JSONObject?,vararg keys:String):String = keys.firstNotNullOfOrNull{key->
        (value?.opt(key) as? String)?.takeIf{it.isNotBlank()}
    }.orEmpty()
    fun number(value:JSONObject?,vararg keys:String):Number? = keys.firstNotNullOfOrNull{key->value?.opt(key) as? Number}
    val start=events.lastOrNull{it.type=="tool.started"||it.type=="subagent.started"}
    val end=events.lastOrNull{it.type=="tool.completed"||it.type=="subagent.completed"}
    val source=start?:end?:events.firstOrNull()
    // A parent receipt for a returned child. Its identity and state are
    // structured fields; the result text is not a failure signal.
    val receipt=events.any(::nativeIsSubagentReceiptEvent)
    val input=start?.let{it.command.ifBlank{it.detail.ifBlank{it.toolDetails.ifBlank{it.text}}}}?:end?.command.orEmpty()
    val args=record(input)
    var output=buildString{
        events.filter{it.type=="tool.output"}.forEach{event->
            if(event.textComplete||event.textSnapshot)setLength(0)
            append(event.text.ifBlank{event.detail})
        }
    }
    end?.text?.takeIf{it.isNotBlank()}?.let{text->
        output=if(end.textComplete||end.textSnapshot||output.isBlank())text
            else if(text==output)output else output+"\n"+text
    }
    val details=record(end?.toolDetails.orEmpty())
    val failed=end?.status in setOf("error","failed","denied","rejected")
    var error=when{
        failed->end?.detail.orEmpty()
        receipt->""
        else->string(details,"error")
    }
    end?.detail?.takeIf{it.isNotBlank()&&it!=input&&!failed&&it!=output}?.let{text->
        output=if(output.isBlank())text else output+"\n"+text
    }
    if(output.isBlank())output=string(details,"output","stdout")
    if(output.isBlank()&&end?.toolDetails?.isNotBlank()==true){
        val metadata=setOf("exitCode","exit_code","durationMs","duration_ms","cwd","filePath","path","error")
        if(details==null||details.keys().asSequence().any{it !in metadata})output=end.toolDetails
    }
    if(output.isBlank()&&type in setOf("plan.updated","workflow.progress","context.compaction"))
        output=events.lastOrNull{it.text.isNotBlank()||it.detail.isNotBlank()}?.let{it.text.ifBlank{it.detail}}.orEmpty()
    val result=record(output)
    if(error.isBlank()&&!receipt)error=string(result,"error")
    val exitCode=end?.exitCode?:when{
        receipt->null
        else->number(details,"exitCode","exit_code")?.toInt()?:number(result,"exitCode","exit_code")?.toInt()
    }
    val durationMs=end?.durationMs?:number(details,"durationMs","duration_ms")?.toLong()?:number(result,"durationMs","duration_ms")?.toLong()
    val seconds=durationMs?.div(1000)?:events.lastOrNull{it.timeUsedSeconds!=null}?.timeUsedSeconds
    val titleHint=events.firstOrNull{it.title.isNotBlank()&&it.title !in setOf("输出","执行完成","工具调用")}?.title.orEmpty().ifBlank{rawTitle}
    val toolNameHint=events.firstOrNull{it.toolName.isNotBlank()}?.toolName.orEmpty()
    val inputCommand=events.firstOrNull{it.type !in setOf("tool.output","tool.completed")&&it.command.isNotBlank()}?.command.orEmpty()
    val inputDetail=events.firstOrNull{it.type !in setOf("tool.output","tool.completed")&&(it.detail.isNotBlank()||it.toolDetails.isNotBlank())}?.let{it.detail.ifBlank{it.toolDetails}}.orEmpty()
    val commandHint=inputCommand.ifBlank{inputDetail}
    val name=toolNameHint.ifBlank{titleHint}
    val variant=nativeClassifyTool(titleHint,commandHint,type,toolNameHint)
    var state=when(end?.status?:events.lastOrNull{it.status.isNotBlank()}?.status.orEmpty()){
        "cancelled","canceled","interrupted","stopped","aborted"->NativeToolLifecycle.STOPPED
        "error","failed","denied","rejected"->NativeToolLifecycle.ERROR
        "ok","completed","success"->NativeToolLifecycle.OK
        "running","in_progress"->NativeToolLifecycle.RUNNING
        "pending","queued","preparing"->NativeToolLifecycle.PREPARING
        ""->if(end!=null||type in setOf("plan.updated","file.changed","diff.updated"))NativeToolLifecycle.OK else NativeToolLifecycle.UNKNOWN
        else->NativeToolLifecycle.UNKNOWN
    }
    if(!receipt&&state!=NativeToolLifecycle.STOPPED&&exitCode!=null&&exitCode!=0)state=NativeToolLifecycle.ERROR
    val command=if(variant==NativeToolVariant.BASH){
        string(args,"command","cmd","script","CommandLine")
            .ifBlank{extractPartialJsonStringField(input,setOf("command","cmd","script","CommandLine")).orEmpty()}
            .ifBlank{input.ifBlank{end?.command.orEmpty()}}
    }else source?.command.orEmpty()
    val cwd=source?.cwd.orEmpty()
        .ifBlank{string(args,"cwd","workdir","Cwd")}
        .ifBlank{extractPartialJsonStringField(input,setOf("cwd","workdir","Cwd")).orEmpty()}
        .ifBlank{string(details,"cwd")}
    val files=(events.flatMap{it.files}+events.flatMap{it.fileChanges.map{fc->fc.path}}).filter{it.isNotBlank()}.distinct()
    val filePath=files.firstOrNull()
        ?:string(args,"file_path","filePath","path","Path","TargetFile","AbsolutePath","file")
            .ifBlank{extractPartialJsonStringField(input,setOf("file_path","filePath","path","Path","TargetFile","AbsolutePath","file")).orEmpty()}
            .ifBlank{string(details,"filePath","path")}
            .takeIf{it.isNotBlank()}
    val patch=events.lastOrNull{it.diff.isNotBlank()}?.diff.orEmpty()
    if(patch.isNotBlank())output=patch
    val change=type in setOf("file.changed","diff.updated")||patch.isNotBlank()||input.trimStart().startsWith("*** Begin Patch")
    val summary=nativeDeriveToolSummary(variant,command.ifBlank{input},output,input,files)
    val hints=events.flatMap{event->
        if(event.type=="tool.output"||event.type=="tool.completed") listOf(event.toolName,event.title)
        else listOf(event.toolName,event.title,event.command,event.detail,event.toolDetails)
    }.filter{it.isNotBlank()}.toTypedArray()
    return NativeParsedToolCall(
        variant=variant,state=state,semanticTitle=nativeToolSemanticTitle(variant,name,titleHint,*hints),summary=summary,
        command=command,cwd=cwd,input=input,output=output,error=error,exitCode=exitCode,
        durationSeconds=seconds,durationMs=durationMs,filePath=filePath,fileTargets=files,
        subagent=events.any{it.subagent}||variant==NativeToolVariant.AGENT||receipt,isChange=change,
    )
}

internal enum class NativeEditOpKind { ADD, UPDATE, DELETE, MOVE, WRITE }

internal enum class NativeDiffLineKind { CONTEXT, ADD, REMOVE, HUNK }

internal data class NativeDiffLine(
    val kind: NativeDiffLineKind,
    val text: String,
)

internal data class NativeEditBlock(
    val header: String = "",
    val removedLines: List<String> = emptyList(),
    val addedLines: List<String> = emptyList(),
    val diffLines: List<NativeDiffLine> = emptyList(),
    val content: String = "",
)

internal data class NativeEditFileDetail(
    val path: String,
    val displayName: String,
    val moveFrom: String? = null,
    val kind: NativeEditOpKind = NativeEditOpKind.UPDATE,
    val added: Int? = null,
    val removed: Int? = null,
    val blocks: List<NativeEditBlock> = emptyList(),
)

internal data class NativeActivityRowHeadline(
    val title: String,
    val added: Int? = null,
    val removed: Int? = null,
)

internal data class NativeSubagentDetail(
    val role: String = "",
    val taskSummary: String = "",
    val model: String = "",
    val effort: String = "",
    val statusLabel: String = "",
    val childThreadId: String = "",
    val result: String = "",
    val error: String = "",
    val rawInput: String = "",
    val rawOutput: String = "",
)

internal data class NativeLabeledField(
    val label: String,
    val value: String,
    val monospace: Boolean = false,
)

internal data class NativeToolDetailPresentation(
    val fields: List<NativeLabeledField> = emptyList(),
    val codeBlock: String = "",
    val outputLabel: String = "输出",
    val output: String = "",
    val stdout: String? = null,
    val stderr: String? = null,
    val error: String = "",
    val hasUnrecognizedStructure: Boolean = false,
    val rawInput: String = "",
    val rawOutput: String = "",
)

private val EDIT_PATH_KEYS = setOf("file_path", "filePath", "path", "Path", "TargetFile", "AbsolutePath", "file")
private val EDIT_OLD_KEYS = listOf("old_string", "oldString", "old_text", "oldText", "TargetContent", "search", "old")
private val EDIT_NEW_KEYS = listOf("new_string", "newString", "new_text", "newText", "ReplacementContent", "replace", "new")
private val WRITE_CONTENT_KEYS = setOf("content", "CodeContent", "contents", "text", "body")

private fun normalizePathKey(path: String): String =
    path.replace('\\', '/').removePrefix("a/").removePrefix("b/").trimStart('/').lowercase()

internal fun nativeFileDisplayName(path: String): String {
    val clean = path.replace('\\', '/').trimEnd('/')
    if (clean.isBlank()) return path.trim()
    val name = clean.substringAfterLast('/')
    return name.ifBlank { clean }
}

private fun assignUniqueDisplayNames(files: List<NativeEditFileDetail>): List<NativeEditFileDetail> {
    if (files.size <= 1) return files
    val dupNames = files.groupingBy { it.displayName }.eachCount().filterValues { it > 1 }.keys
    if (dupNames.isEmpty()) return files
    return files.map { item ->
        if (item.displayName !in dupNames) item
        else {
            val parts = item.path.replace('\\', '/').trimEnd('/').split('/').filter { it.isNotBlank() }
            val short = if (parts.size >= 2) "${parts[parts.size - 2]}/${parts.last()}" else item.displayName
            item.copy(displayName = short)
        }
    }
}

private fun splitNormalizedLines(text: String): List<String> {
    if (text.isEmpty()) return emptyList()
    val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
    val lines = normalized.split('\n')
    return if (lines.size > 1 && lines.last().isEmpty()) lines.dropLast(1) else lines
}

private fun buildReplacementEditBlock(oldText: String?, newText: String?, header: String = ""): Triple<NativeEditBlock, Int?, Int?> {
    if (oldText == null && newText == null) {
        return Triple(NativeEditBlock(header = header), null, null)
    }
    val oldLines = oldText?.let(::splitNormalizedLines) ?: emptyList()
    val newLines = newText?.let(::splitNormalizedLines) ?: emptyList()
    if (oldText != null && newText != null) {
        var prefix = 0
        val minLen = minOf(oldLines.size, newLines.size)
        while (prefix < minLen && oldLines[prefix] == newLines[prefix]) prefix++
        var suffix = 0
        while (suffix < minLen - prefix && oldLines[oldLines.size - 1 - suffix] == newLines[newLines.size - 1 - suffix]) suffix++
        val removed = oldLines.subList(prefix, oldLines.size - suffix)
        val added = newLines.subList(prefix, newLines.size - suffix)
        return Triple(
            NativeEditBlock(header = header, removedLines = removed, addedLines = added),
            added.size,
            removed.size,
        )
    }
    return Triple(
        NativeEditBlock(header = header, removedLines = oldLines, addedLines = newLines),
        if (newText != null) newLines.size else null,
        if (oldText != null) oldLines.size else null,
    )
}

private fun parseApplyPatchText(patchText: String): List<NativeEditFileDetail> {
    val lines = patchText.replace("\r\n", "\n").replace('\r', '\n').lines()
    val result = mutableListOf<NativeEditFileDetail>()
    var currentPath = ""
    var currentKind = NativeEditOpKind.UPDATE
    var currentMoveTo: String? = null
    val currentDiffLines = mutableListOf<NativeDiffLine>()
    var addedCount = 0
    var removedCount = 0
    var sawHunkContent = false

    fun flush() {
        if (currentPath.isBlank()) return
        val targetPath = currentMoveTo ?: currentPath
        val kind = if (currentMoveTo != null) NativeEditOpKind.MOVE else currentKind
        val added = if (sawHunkContent) addedCount else null
        val removed = if (sawHunkContent) removedCount else null
        val block = if (currentDiffLines.isNotEmpty()) {
            listOf(NativeEditBlock(diffLines = currentDiffLines.toList()))
        } else emptyList()
        result.add(
            NativeEditFileDetail(
                path = targetPath,
                displayName = nativeFileDisplayName(targetPath),
                moveFrom = if (currentMoveTo != null) nativeFileDisplayName(currentPath) else null,
                kind = kind,
                added = added,
                removed = removed,
                blocks = block,
            )
        )
        currentPath = ""
        currentKind = NativeEditOpKind.UPDATE
        currentMoveTo = null
        currentDiffLines.clear()
        addedCount = 0
        removedCount = 0
        sawHunkContent = false
    }

    for (line in lines) {
        when {
            line.startsWith("*** Begin Patch") || line.startsWith("*** End Patch") || line.startsWith("*** End of File") -> Unit
            line.startsWith("*** Add File:") -> {
                flush()
                currentPath = line.removePrefix("*** Add File:").trim()
                currentKind = NativeEditOpKind.ADD
            }
            line.startsWith("*** Update File:") -> {
                flush()
                currentPath = line.removePrefix("*** Update File:").trim()
                currentKind = NativeEditOpKind.UPDATE
            }
            line.startsWith("*** Delete File:") -> {
                flush()
                currentPath = line.removePrefix("*** Delete File:").trim()
                currentKind = NativeEditOpKind.DELETE
            }
            line.startsWith("*** Move to:") -> {
                currentMoveTo = line.removePrefix("*** Move to:").trim()
            }
            currentPath.isNotBlank() && line.startsWith("@@") -> {
                currentDiffLines.add(NativeDiffLine(NativeDiffLineKind.HUNK, line))
            }
            currentPath.isNotBlank() && line.startsWith("+") -> {
                sawHunkContent = true
                addedCount++
                currentDiffLines.add(NativeDiffLine(NativeDiffLineKind.ADD, line.drop(1)))
            }
            currentPath.isNotBlank() && line.startsWith("-") -> {
                sawHunkContent = true
                removedCount++
                currentDiffLines.add(NativeDiffLine(NativeDiffLineKind.REMOVE, line.drop(1)))
            }
            currentPath.isNotBlank() && line.startsWith(" ") -> {
                sawHunkContent = true
                currentDiffLines.add(NativeDiffLine(NativeDiffLineKind.CONTEXT, line.drop(1)))
            }
        }
    }
    flush()
    return result
}

private fun parseUnifiedDiffText(diffText: String): List<NativeEditFileDetail> {
    val lines = diffText.replace("\r\n", "\n").replace('\r', '\n').lines()
    val result = mutableListOf<NativeEditFileDetail>()
    var oldPath = ""
    var newPath = ""
    val diffLines = mutableListOf<NativeDiffLine>()
    var addedCount = 0
    var removedCount = 0
    var sawHunk = false

    fun flush() {
        val rawTarget = when {
            newPath.isNotBlank() && newPath != "/dev/null" -> newPath.removePrefix("b/")
            oldPath.isNotBlank() && oldPath != "/dev/null" -> oldPath.removePrefix("a/")
            else -> ""
        }
        if (rawTarget.isBlank()) {
            diffLines.clear(); addedCount = 0; removedCount = 0; sawHunk = false; return
        }
        val kind = when {
            oldPath == "/dev/null" -> NativeEditOpKind.ADD
            newPath == "/dev/null" -> NativeEditOpKind.DELETE
            oldPath.isNotBlank() && newPath.isNotBlank() && oldPath.removePrefix("a/") != newPath.removePrefix("b/") -> NativeEditOpKind.MOVE
            else -> NativeEditOpKind.UPDATE
        }
        result.add(
            NativeEditFileDetail(
                path = rawTarget,
                displayName = nativeFileDisplayName(rawTarget),
                moveFrom = if (kind == NativeEditOpKind.MOVE) nativeFileDisplayName(oldPath.removePrefix("a/")) else null,
                kind = kind,
                added = if (sawHunk) addedCount else null,
                removed = if (sawHunk) removedCount else null,
                blocks = if (diffLines.isNotEmpty()) listOf(NativeEditBlock(diffLines = diffLines.toList())) else emptyList(),
            )
        )
        oldPath = ""; newPath = ""; diffLines.clear(); addedCount = 0; removedCount = 0; sawHunk = false
    }

    for (line in lines) {
        when {
            line.startsWith("diff --git ") -> {
                flush()
                val parts = line.removePrefix("diff --git ").trim().split(Regex("\\s+"), limit = 2)
                if (parts.size == 2) {
                    oldPath = parts[0]
                    newPath = parts[1]
                }
            }
            line.startsWith("--- ") -> {
                if (sawHunk) flush()
                oldPath = line.removePrefix("--- ").trim().substringBefore('\t')
            }
            line.startsWith("+++ ") -> {
                newPath = line.removePrefix("+++ ").trim().substringBefore('\t')
            }
            line.startsWith("@@") -> {
                sawHunk = true
                diffLines.add(NativeDiffLine(NativeDiffLineKind.HUNK, line))
            }
            sawHunk && line.startsWith("+") && !line.startsWith("+++") -> {
                addedCount++
                diffLines.add(NativeDiffLine(NativeDiffLineKind.ADD, line.drop(1)))
            }
            sawHunk && line.startsWith("-") && !line.startsWith("---") -> {
                removedCount++
                diffLines.add(NativeDiffLine(NativeDiffLineKind.REMOVE, line.drop(1)))
            }
            sawHunk && line.startsWith(" ") -> {
                diffLines.add(NativeDiffLine(NativeDiffLineKind.CONTEXT, line.drop(1)))
            }
        }
    }
    flush()
    return result
}

internal fun nativeExtractEditDetails(entry: NativeActivityItem): List<NativeEditFileDetail> {
    val parsed = entry.parsed
    if (parsed.variant != NativeToolVariant.EDIT && parsed.variant != NativeToolVariant.WRITE &&
        entry.type != "file.changed" && entry.type != "diff.updated"
    ) return emptyList()

    val statsByPath = mutableMapOf<String, NativeFileChange>()
    entry.sourceEvents.forEach { ev ->
        ev.fileChanges.forEach { fc ->
            if (fc.path.isNotBlank()) statsByPath[normalizePathKey(fc.path)] = fc
        }
    }

    fun applyServerStats(items: List<NativeEditFileDetail>): List<NativeEditFileDetail> {
        return assignUniqueDisplayNames(items.map { item ->
            val fc = statsByPath[normalizePathKey(item.path)]
            if (fc == null) item
            else item.copy(added = fc.added ?: item.added, removed = fc.removed ?: item.removed)
        })
    }

    val patchCandidates = buildList {
        entry.sourceEvents.lastOrNull { it.diff.isNotBlank() }?.diff?.let(::add)
        if (parsed.output.isNotBlank()) add(parsed.output)
        if (parsed.input.isNotBlank()) add(parsed.input)
        entry.sourceEvents.forEach { ev ->
            if (ev.command.isNotBlank()) add(ev.command)
            if (ev.text.isNotBlank()) add(ev.text)
        }
    }
    for (candidate in patchCandidates) {
        if (candidate.contains("*** Begin Patch") || candidate.contains("*** Update File:") || candidate.contains("*** Add File:") || candidate.contains("*** Delete File:")) {
            val fromPatch = parseApplyPatchText(candidate)
            if (fromPatch.isNotEmpty()) return applyServerStats(fromPatch)
        }
    }
    for (candidate in patchCandidates) {
        if (candidate.contains("@@") && (candidate.contains("--- ") || candidate.contains("+++ ") || candidate.contains("diff --git "))) {
            val fromDiff = parseUnifiedDiffText(candidate)
            if (fromDiff.isNotEmpty()) return applyServerStats(fromDiff)
        }
    }

    // Parse structured JSON arguments (edit_file, replace_file_content, multi_replace_file_content, write_file, create_file)
    val rawArgs = parsed.input.ifBlank { parsed.command }.ifBlank {
        entry.sourceEvents.firstOrNull { it.type != "tool.output" && it.type != "tool.completed" && (it.command.isNotBlank() || it.detail.isNotBlank() || it.toolDetails.isNotBlank()) }
            ?.let { it.command.ifBlank { it.detail.ifBlank { it.toolDetails } } }.orEmpty()
    }
    val jsonArgs = nativeParseJsonObject(rawArgs)

    fun jsonStr(obj: JSONObject?, keys: Iterable<String>): String? = keys.firstNotNullOfOrNull { key ->
        obj?.opt(key)?.takeIf { it is String }?.let { it as String }
    }

    val pathFromArgs = jsonStr(jsonArgs, EDIT_PATH_KEYS)?.takeIf { it.isNotBlank() }
        ?: extractPartialJsonStringField(rawArgs, EDIT_PATH_KEYS)?.takeIf { it.isNotBlank() }
        ?: parsed.filePath
        ?: entry.files.firstOrNull()

    if (jsonArgs != null) {
        val chunks = jsonArgs.optJSONArray("edits") ?: jsonArgs.optJSONArray("ReplacementChunks") ?: jsonArgs.optJSONArray("changes")
        if (chunks != null && chunks.length() > 0 && !pathFromArgs.isNullOrBlank()) {
            val blocks = mutableListOf<NativeEditBlock>()
            var totalAdded = 0
            var totalRemoved = 0
            var hasStats = false
            for (i in 0 until chunks.length()) {
                val chunk = chunks.optJSONObject(i) ?: continue
                val oldVal = jsonStr(chunk, EDIT_OLD_KEYS)
                val newVal = jsonStr(chunk, EDIT_NEW_KEYS)
                val startLine = (chunk.opt("StartLine") as? Number ?: chunk.opt("start_line") as? Number)?.toInt()
                val endLine = (chunk.opt("EndLine") as? Number ?: chunk.opt("end_line") as? Number)?.toInt()
                val header = when {
                    startLine != null && endLine != null -> "第 $startLine–$endLine 行"
                    startLine != null -> "第 $startLine 行起"
                    chunks.length() > 1 -> "修改 #${i + 1}"
                    else -> ""
                }
                val (block, add, rem) = buildReplacementEditBlock(oldVal, newVal, header)
                blocks.add(block)
                if (add != null || rem != null) {
                    hasStats = true
                    totalAdded += add ?: 0
                    totalRemoved += rem ?: 0
                }
            }
            if (blocks.isNotEmpty()) {
                return applyServerStats(
                    listOf(
                        NativeEditFileDetail(
                            path = pathFromArgs,
                            displayName = nativeFileDisplayName(pathFromArgs),
                            kind = NativeEditOpKind.UPDATE,
                            added = if (hasStats) totalAdded else null,
                            removed = if (hasStats) totalRemoved else null,
                            blocks = blocks,
                        )
                    )
                )
            }
        }

        val oldSingle = jsonStr(jsonArgs, EDIT_OLD_KEYS)
        val newSingle = jsonStr(jsonArgs, EDIT_NEW_KEYS)
        if ((oldSingle != null || newSingle != null) && !pathFromArgs.isNullOrBlank()) {
            val (block, add, rem) = buildReplacementEditBlock(oldSingle, newSingle)
            return applyServerStats(
                listOf(
                    NativeEditFileDetail(
                        path = pathFromArgs,
                        displayName = nativeFileDisplayName(pathFromArgs),
                        kind = if (oldSingle.isNullOrEmpty() && newSingle != null) NativeEditOpKind.ADD else NativeEditOpKind.UPDATE,
                        added = add,
                        removed = rem,
                        blocks = listOf(block),
                    )
                )
            )
        }

        val content = jsonStr(jsonArgs, WRITE_CONTENT_KEYS)
        if (content != null && !pathFromArgs.isNullOrBlank()) {
            val rawTool = entry.sourceEvents.firstOrNull { it.toolName.isNotBlank() }?.toolName.orEmpty().lowercase()
            val isExplicitCreate = rawTool in setOf("create_file", "new_file") ||
                jsonArgs.optBoolean("isNew", false) ||
                (jsonArgs.has("Overwrite") && !jsonArgs.optBoolean("Overwrite", true)) ||
                (jsonArgs.has("overwrite") && !jsonArgs.optBoolean("overwrite", true))
            val addedLines = if (isExplicitCreate) splitNormalizedLines(content).size else null
            return applyServerStats(
                listOf(
                    NativeEditFileDetail(
                        path = pathFromArgs,
                        displayName = nativeFileDisplayName(pathFromArgs),
                        kind = if (isExplicitCreate) NativeEditOpKind.ADD else NativeEditOpKind.WRITE,
                        added = addedLines,
                        removed = if (isExplicitCreate) 0 else null,
                        blocks = listOf(NativeEditBlock(content = content)),
                    )
                )
            )
        }
    } else if (rawArgs.trimStart().startsWith("{") && !pathFromArgs.isNullOrBlank()) {
        // Streaming/truncated JSON fallback without corrupting literal backslashes
        val oldPartial = extractPartialJsonStringField(rawArgs, EDIT_OLD_KEYS.toSet())
        val newPartial = extractPartialJsonStringField(rawArgs, EDIT_NEW_KEYS.toSet())
        val contentPartial = extractPartialJsonStringField(rawArgs, WRITE_CONTENT_KEYS)
        if (oldPartial != null || newPartial != null) {
            val (block, add, rem) = buildReplacementEditBlock(oldPartial, newPartial)
            return applyServerStats(
                listOf(
                    NativeEditFileDetail(
                        path = pathFromArgs,
                        displayName = nativeFileDisplayName(pathFromArgs),
                        kind = NativeEditOpKind.UPDATE,
                        added = add,
                        removed = rem,
                        blocks = listOf(block),
                    )
                )
            )
        }
        if (contentPartial != null) {
            return applyServerStats(
                listOf(
                    NativeEditFileDetail(
                        path = pathFromArgs,
                        displayName = nativeFileDisplayName(pathFromArgs),
                        kind = NativeEditOpKind.WRITE,
                        blocks = listOf(NativeEditBlock(content = contentPartial)),
                    )
                )
            )
        }
    }

    val fallbackPaths = (entry.files + entry.sourceEvents.flatMap { it.fileChanges.map { fc -> fc.path } } + listOfNotNull(pathFromArgs))
        .filter { it.isNotBlank() }
        .distinct()
    if (fallbackPaths.isNotEmpty()) {
        return applyServerStats(
            fallbackPaths.map { p ->
                NativeEditFileDetail(
                    path = p,
                    displayName = nativeFileDisplayName(p),
                    kind = if (parsed.variant == NativeToolVariant.WRITE) NativeEditOpKind.WRITE else NativeEditOpKind.UPDATE,
                )
            }
        )
    }
    return emptyList()
}

// Row headlines use metadata and a bounded input prefix; full parsing runs after opening.
internal fun nativeActivityRowHeadline(entry: NativeActivityItem): NativeActivityRowHeadline {
    val variant = entry.variant
    val source = entry.sourceEvents.firstOrNull { it.type == "tool.started" } ?: entry.sourceEvents.firstOrNull()
    val boundedInput = source?.let { it.command.ifBlank { it.detail.ifBlank { it.toolDetails.ifBlank { it.text } } } }?.take(1024).orEmpty()
    val toolName = entry.sourceEvents.firstOrNull { it.toolName.isNotBlank() }?.toolName.orEmpty()

    if (variant == NativeToolVariant.EDIT || variant == NativeToolVariant.WRITE ||
        entry.type == "file.changed" || entry.type == "diff.updated"
    ) {
        val changesByPath = linkedMapOf<String, NativeFileChange>()
        entry.sourceEvents.forEach { ev ->
            ev.fileChanges.forEach { fc ->
                if (fc.path.isNotBlank()) {
                    val key = normalizePathKey(fc.path)
                    val prev = changesByPath[key]
                    changesByPath[key] = fc.copy(
                        added = fc.added ?: prev?.added,
                        removed = fc.removed ?: prev?.removed,
                    )
                }
            }
        }
        val paths = buildList {
            entry.files.forEach { if (it.isNotBlank()) add(it) }
            if (isEmpty()) {
                changesByPath.values.forEach { add(it.path) }
            }
            if (isEmpty() && boundedInput.isNotBlank()) {
                extractPartialJsonStringField(boundedInput, EDIT_PATH_KEYS)
                    ?.takeIf { it.isNotBlank() }
                    ?.let(::add)
            }
        }.distinctBy { normalizePathKey(it) }

        if (paths.isNotEmpty()) {
            val completeStats = paths.all { normalizePathKey(it) in changesByPath }
            val totalAdded = if (completeStats && changesByPath.values.all { it.added != null }) changesByPath.values.sumOf { it.added!! } else null
            val totalRemoved = if (completeStats && changesByPath.values.all { it.removed != null }) changesByPath.values.sumOf { it.removed!! } else null
            val rawTool = toolName.lowercase()
            val verb = when {
                entry.title.startsWith("应用补丁") -> "应用补丁"
                entry.title.startsWith("新建") || rawTool in setOf("create_file", "new_file") -> "新建"
                entry.title.startsWith("删除") -> "删除"
                entry.title.startsWith("移动") -> "移动"
                entry.title.startsWith("写入") || variant == NativeToolVariant.WRITE -> "写入"
                else -> "编辑"
            }
            val displayNames = paths.map { nativeFileDisplayName(it) }
            val title = if (displayNames.size == 1) {
                "$verb · ${displayNames[0]}"
            } else {
                "$verb ${displayNames.size} 个文件 · ${displayNames.joinToString(", ")}"
            }
            return NativeActivityRowHeadline(title = title, added = totalAdded, removed = totalRemoved)
        }
    }

    if (variant == NativeToolVariant.AGENT || entry.type in setOf("subagent.started", "subagent.completed")) {
        val role = extractPartialJsonStringField(boundedInput, setOf("subagent_type", "agent_type", "agent", "role", "name"))
            ?.trim()
            .orEmpty()
        val desc = extractPartialJsonStringField(boundedInput, setOf("description", "task", "prompt", "instruction"))
            ?.lineSequence()
            ?.firstOrNull()
            ?.trim()
            .orEmpty()
        if (role.isNotBlank() || desc.isNotBlank()) {
            val parts = buildList {
                add(role.ifBlank { "子代理" })
                if (desc.isNotBlank()) add(desc.take(60))
            }
            return NativeActivityRowHeadline(title = parts.joinToString(" · "))
        }
        return NativeActivityRowHeadline(title = entry.title)
    }

    if (variant == NativeToolVariant.READ || variant == NativeToolVariant.SEARCH) {
        if (!entry.title.contains("·")) {
            val primary = when (variant) {
                NativeToolVariant.READ -> {
                    val target = entry.files.firstOrNull()
                        ?: extractPartialJsonStringField(boundedInput, setOf("file_path", "filePath", "path", "Path", "TargetFile", "AbsolutePath", "DirectoryPath", "url", "Url"))
                    val base = target?.takeIf { it.isNotBlank() }?.let { nativeFileDisplayName(it) }.orEmpty()
                    if (base.isNotBlank()) {
                        val parsedObj = nativeParseJsonObject(boundedInput)
                        val startLine = parsedObj?.optInt("StartLine", 0)?.takeIf { it > 0 } ?: parsedObj?.optInt("start_line", 0)?.takeIf { it > 0 }
                        val endLine = parsedObj?.optInt("EndLine", 0)?.takeIf { it > 0 } ?: parsedObj?.optInt("end_line", 0)?.takeIf { it > 0 }
                        if (startLine != null) "$base#L$startLine${if (endLine != null && endLine >= startLine) "-$endLine" else ""}" else base
                    } else ""
                }
                NativeToolVariant.SEARCH -> {
                    extractPartialJsonStringField(boundedInput, setOf("query", "pattern", "Pattern", "Query", "search_term", "SearchQuery", "DirectoryPath", "SearchDirectory"))
                        ?.lineSequence()
                        ?.firstOrNull()
                        ?.trim()
                        .orEmpty()
                }
                else -> ""
            }
            if (primary.isNotBlank()) {
                return NativeActivityRowHeadline(title = "${entry.title} · ${primary.take(60)}")
            }
        }
    }

    if (variant == NativeToolVariant.BASH && !entry.title.contains("·")) {
        val summary = extractPartialJsonStringField(boundedInput, setOf("toolSummary", "Description", "description"))
            ?.lineSequence()?.firstOrNull()?.trim().orEmpty()
        if (summary.isNotBlank()) {
            val clean = summary.take(60)
            val title = when {
                entry.title in setOf("运行命令", "执行命令", "命令执行", "工具调用") || entry.title == clean || entry.title == summary -> clean
                else -> "${entry.title} · $clean"
            }
            return NativeActivityRowHeadline(title = title)
        }
    }

    if (!entry.title.contains("·") && entry.type != "reasoning.summary") {
        val focusOrSummary = extractPartialJsonStringField(boundedInput, setOf("focus", "toolSummary", "Description", "description", "title"))
            ?.lineSequence()?.firstOrNull()?.trim().orEmpty()
        if (focusOrSummary.isNotBlank()) {
            val clean = focusOrSummary.take(60)
            val title = when {
                entry.title in setOf("运行命令", "执行命令", "命令执行", "工具调用") || entry.title == clean || entry.title == focusOrSummary -> clean
                else -> "${entry.title} · $clean"
            }
            return NativeActivityRowHeadline(title = title)
        }
    }

    return NativeActivityRowHeadline(title = entry.title)
}

private fun unwrapMcpReceipt(raw: String): JSONObject? {
    val obj = nativeParseJsonObject(raw) ?: return null
    val blocks = obj.optJSONArray("content") ?: return obj
    for (i in 0 until blocks.length()) {
        val block = blocks.optJSONObject(i) ?: continue
        if (block.optString("type") == "text") {
            val inner = nativeParseJsonObject(block.optString("text"))
            if (inner != null) return inner
        }
    }
    return obj
}

private fun unwrapMcpText(raw: String): String? {
    val obj = nativeParseJsonObject(raw) ?: return null
    val blocks = obj.optJSONArray("content") ?: return null
    val parts = mutableListOf<String>()
    for (i in 0 until blocks.length()) {
        val block = blocks.optJSONObject(i) ?: continue
        if (block.optString("type") == "text") {
            val t = block.optString("text")
            if (t.isNotBlank()) parts.add(t)
        }
    }
    return parts.takeIf { it.isNotEmpty() }?.joinToString("\n")
}

private val SUBAGENT_NOTIFICATION_TAG = Regex("<subagent_notification>([\\s\\S]*?)</subagent_notification>", RegexOption.IGNORE_CASE)

/** True when this event is the parent's receipt for a returned subagent, not a tool call. */
internal fun nativeIsSubagentReceiptEvent(event: ChatEvent): Boolean =
    event.itemId.startsWith("subagent-notification:") ||
        event.messageSource?.kind in setOf("subagent_notification", "subagent-notification") ||
        (event.type in setOf("user.message", "tool.completed") &&
            (nativeInternalNotificationText(event.text) || nativeInternalNotificationText(event.detail)))

/**
 * The child state the notification itself reports. Only its structured status
 * object counts: result prose and MCP envelopes are not failure signals.
 */
internal fun nativeSubagentNotificationState(event: ChatEvent): NativeToolLifecycle {
    val raw = event.detail.ifBlank { event.text }
    if (raw.isBlank()) return NativeToolLifecycle.UNKNOWN
    var state = NativeToolLifecycle.UNKNOWN
    SUBAGENT_NOTIFICATION_TAG.findAll(raw).forEach { match ->
        val status = runCatching { JSONObject(match.groupValues[1]).optJSONObject("status") }.getOrNull()
            ?: return@forEach
        val key = listOf("completed", "errored", "error", "interrupted", "shutdown")
            .firstOrNull { status.opt(it) is String }
        val next = when (key) {
            "completed" -> NativeToolLifecycle.OK
            "errored", "error" -> NativeToolLifecycle.ERROR
            "interrupted", "shutdown" -> NativeToolLifecycle.STOPPED
            else -> NativeToolLifecycle.UNKNOWN
        }
        state = when {
            state == NativeToolLifecycle.ERROR || next == NativeToolLifecycle.ERROR -> NativeToolLifecycle.ERROR
            state == NativeToolLifecycle.STOPPED || next == NativeToolLifecycle.STOPPED -> NativeToolLifecycle.STOPPED
            next == NativeToolLifecycle.OK -> NativeToolLifecycle.OK
            else -> state
        }
    }
    return state
}

private fun formatSubagentStatus(rawState: String, fallback: NativeToolLifecycle): String {
    val normalized = rawState.trim().lowercase()
    return when (normalized) {
        "completed", "ok", "success", "done", "finished" -> "已完成"
        "running", "in_progress", "active" -> "进行中"
        "pending", "queued", "preparing", "starting" -> "准备中"
        "failed", "error", "errored", "denied", "rejected" -> "失败"
        "stopped", "cancelled", "canceled", "interrupted", "aborted", "shutdown" -> "已停止"
        "" -> when (fallback) {
            NativeToolLifecycle.OK -> "已完成"
            NativeToolLifecycle.RUNNING -> "进行中"
            NativeToolLifecycle.PREPARING -> "准备中"
            NativeToolLifecycle.ERROR -> "失败"
            NativeToolLifecycle.STOPPED -> "已停止"
            NativeToolLifecycle.UNKNOWN -> ""
        }
        else -> rawState.trim()
    }
}

private val SUBAGENT_WRAPPER_KEYS = setOf(
    "taskId", "task_id", "runId", "run_id", "parentThreadId", "parent_thread_id",
    "childId", "childThreadId", "child_thread_id", "subagentThreadId", "threadId", "sessionId",
    "callId", "toolUseId", "uuid", "id", "state", "status", "model", "actualModel", "actual_model",
    "effort", "reasoning_effort", "reasoningEffort", "thinking_level", "thinkingLevel", "actualEffort", "actual_effort",
)

internal fun nativeParseSubagentDetail(detail: NativePreparedActivityDetail): NativeSubagentDetail {
    val parsed = detail.entry.parsed
    val receipt = detail.entry.sourceEvents.any(::nativeIsSubagentReceiptEvent)
    val rawInput = parsed.input.ifBlank { detail.input }
    val rawOutput = parsed.output.ifBlank { detail.output }.ifBlank { detail.text }
    val inputObj = nativeParseJsonObject(rawInput)
    val receiptObj = unwrapMcpReceipt(rawOutput) ?: unwrapMcpReceipt(detail.text)
    val detailsObj = detail.entry.sourceEvents.lastOrNull { it.toolDetails.isNotBlank() }?.let { unwrapMcpReceipt(it.toolDetails) }

    fun pick(vararg objs: JSONObject?, keys: List<String>): String {
        for (obj in objs) {
            if (obj == null) continue
            for (k in keys) {
                val v = obj.opt(k)
                if (v is String && v.isNotBlank()) return v.trim()
            }
        }
        return ""
    }

    val role = pick(receiptObj, detailsObj, inputObj, keys = listOf("role", "nickname", "name", "agentType", "agent_type", "subagentType", "subagent_type"))
    val taskSummary = pick(inputObj, receiptObj, detailsObj, keys = listOf("description", "task", "summary", "objective", "prompt", "instruction", "message"))
        .ifBlank { extractPartialJsonStringField(rawInput, setOf("description", "task", "prompt", "instruction", "message")).orEmpty() }
        .ifBlank { if (inputObj == null && !rawInput.trimStart().startsWith("{")) rawInput.trim() else "" }

    val model = pick(receiptObj, detailsObj, inputObj, keys = listOf("actualModel", "actual_model", "model"))
    val effortRaw = pick(receiptObj, detailsObj, inputObj, keys = listOf("actualEffort", "actual_effort", "reasoningEffort", "reasoning_effort", "effort", "thinkingLevel", "thinking_level"))
    val effort = if (effortRaw.isNotBlank()) effortName(effortRaw) else ""
    val stateRaw = pick(receiptObj, detailsObj, keys = listOf("state", "status"))
    // The notification's own structured status outranks a lifecycle inferred
    // from the surrounding envelope.
    val structuredState = if (receipt) detail.entry.sourceEvents.firstNotNullOfOrNull { event ->
        nativeSubagentNotificationState(event).takeIf { it != NativeToolLifecycle.UNKNOWN }
    } else null
    val statusLabel = formatSubagentStatus(stateRaw, structuredState ?: parsed.state)
    val receiptChildId = if (!receipt) "" else detail.entry.sourceEvents.asSequence()
        .map { it.itemId }
        .firstOrNull { it.startsWith("subagent-notification:") }
        ?.removePrefix("subagent-notification:")
        ?.split('|')
        ?.map { it.trim() }
        ?.firstOrNull { it.isNotBlank() }
        .orEmpty()
    val childId = pick(receiptObj, detailsObj, keys = listOf("childId", "childThreadId", "child_thread_id", "subagentThreadId", "sessionId"))
        .ifBlank {
            val tid = pick(receiptObj, detailsObj, keys = listOf("threadId"))
            val pid = pick(receiptObj, detailsObj, inputObj, keys = listOf("parentThreadId", "parent_thread_id"))
            if (tid.isNotBlank() && tid != pid) tid else ""
        }
        .ifBlank { receiptChildId }

    val resultText = pick(receiptObj, detailsObj, keys = listOf("result", "summary", "message", "output", "text"))
        .ifBlank {
            unwrapMcpText(rawOutput).orEmpty().let { unwrapped ->
                val inner = nativeParseJsonObject(unwrapped)
                if (inner != null) pick(inner, keys = listOf("result", "summary", "message", "output", "text")) else unwrapped
            }
        }
        .ifBlank {
            if (receiptObj == null && rawOutput.isNotBlank() && !rawOutput.trimStart().startsWith("{")) rawOutput.trim()
            else if (receiptObj != null && receiptObj.keys().asSequence().all { it in SUBAGENT_WRAPPER_KEYS }) ""
            else ""
        }

    return NativeSubagentDetail(
        role = role,
        taskSummary = taskSummary,
        model = model,
        effort = effort,
        statusLabel = statusLabel,
        childThreadId = childId,
        result = resultText,
        error = parsed.error.ifBlank { detail.error },
        // The receipt's payload is already summarized above; its raw envelope
        // is hidden while the child stays reachable through childThreadId.
        rawInput = if (receipt) "" else rawInput,
        rawOutput = if (receipt) "" else rawOutput,
    )
}

internal fun nativePresentToolDetail(detail: NativePreparedActivityDetail): NativeToolDetailPresentation {
    val parsed = detail.entry.parsed
    val receipt = detail.entry.sourceEvents.any(::nativeIsSubagentReceiptEvent)
    val rawInput = parsed.input.ifBlank { detail.input }
    val rawOutput = parsed.output.ifBlank { detail.output }
    val inputObj = nativeParseJsonObject(rawInput)
    val outputObj = unwrapMcpReceipt(rawOutput) ?: nativeParseJsonObject(rawOutput)

    fun str(obj: JSONObject?, vararg keys: String): String = keys.firstNotNullOfOrNull { k ->
        (obj?.opt(k) as? String)?.takeIf { it.isNotBlank() }?.trim()
    }.orEmpty()

    fun arrOrStr(obj: JSONObject?, vararg keys: String): String {
        if (obj == null) return ""
        for (k in keys) {
            val v = obj.opt(k)
            if (v is String && v.isNotBlank()) return v.trim()
            if (v is JSONArray && v.length() > 0) {
                val list = (0 until v.length()).mapNotNull { idx -> v.opt(idx)?.toString()?.takeIf { it.isNotBlank() } }
                if (list.isNotEmpty()) return list.joinToString("、")
            }
        }
        return ""
    }

    val fields = mutableListOf<NativeLabeledField>()
    var codeBlock = ""
    var outputLabel = "输出"
    var resolvedOutput = unwrapMcpText(rawOutput) ?: rawOutput
    val stdout = outputObj?.opt("stdout") as? String
    val stderr = outputObj?.opt("stderr") as? String
    var hasUnrecognized = false

    when (parsed.variant) {
        NativeToolVariant.BASH -> {
            val desc = str(inputObj, "description", "summary")
            if (desc.isNotBlank()) fields.add(NativeLabeledField("说明", desc))
            if (parsed.cwd.isNotBlank()) fields.add(NativeLabeledField("目录", parsed.cwd, monospace = true))
            parsed.exitCode?.let { fields.add(NativeLabeledField("退出码", it.toString(), monospace = true)) }
            if (parsed.durationMs != null) fields.add(NativeLabeledField("耗时", "${parsed.durationMs} ms"))
            else parsed.durationSeconds?.let { fields.add(NativeLabeledField("耗时", "${it}秒")) }
            if (outputObj != null && stdout == null && stderr == null) {
                resolvedOutput = str(outputObj, "output", "result", "text").ifBlank { resolvedOutput }
            }
        }
        NativeToolVariant.READ -> {
            val url = str(inputObj, "url", "Url")
            if (url.isNotBlank()) fields.add(NativeLabeledField("链接", url, monospace = true))
            val start = (inputObj?.opt("offset") as? Number ?: inputObj?.opt("start_line") as? Number ?: inputObj?.opt("StartLine") as? Number)?.toInt()
            val limit = (inputObj?.opt("limit") as? Number)?.toInt()
            val end = (inputObj?.opt("end_line") as? Number ?: inputObj?.opt("EndLine") as? Number)?.toInt()
            val range = when {
                start != null && end != null -> "第 $start–$end 行"
                start != null && limit != null -> "第 $start 行起，共 $limit 行"
                start != null -> "第 $start 行起"
                limit != null -> "前 $limit 行"
                else -> ""
            }
            if (range.isNotBlank()) fields.add(NativeLabeledField("范围", range))
            val query = str(inputObj, "query", "ItemName")
            if (query.isNotBlank()) fields.add(NativeLabeledField("目标", query))
            outputLabel = "内容"
            if (outputObj != null) {
                resolvedOutput = str(outputObj, "content", "text", "output", "result").ifBlank { resolvedOutput }
            }
        }
        NativeToolVariant.SEARCH -> {
            val query = arrOrStr(inputObj, "query", "queries", "pattern", "Query", "search_term", "SearchQuery")
                .ifBlank { extractPartialJsonStringField(rawInput, setOf("query", "pattern", "Query")).orEmpty() }
            if (query.isNotBlank()) fields.add(NativeLabeledField("关键词", query, monospace = true))
            val targetPath = arrOrStr(inputObj, "path", "paths", "dir", "directory", "SearchPath", "TargetDirectory", "SearchDirectory")
                .ifBlank { parsed.filePath.orEmpty() }
            if (targetPath.isNotBlank()) fields.add(NativeLabeledField("路径", targetPath, monospace = true))
            val filter = arrOrStr(inputObj, "glob", "include", "Includes", "type", "MatchPerLine")
            if (filter.isNotBlank()) fields.add(NativeLabeledField("过滤", filter, monospace = true))
            outputLabel = "结果"
            if (outputObj != null) {
                resolvedOutput = str(outputObj, "output", "result", "text").ifBlank { resolvedOutput }
            }
        }
        NativeToolVariant.CODE -> {
            val desc = str(inputObj, "description", "summary")
            if (desc.isNotBlank()) fields.add(NativeLabeledField("说明", desc))
            val lang = str(inputObj, "language", "lang")
            if (lang.isNotBlank()) fields.add(NativeLabeledField("语言", lang))
            codeBlock = str(inputObj, "code", "script", "Code")
                .ifBlank { extractPartialJsonStringField(rawInput, setOf("code", "script")).orEmpty() }
            if (codeBlock.isBlank() && inputObj == null && rawInput.isNotBlank() && !rawInput.trimStart().startsWith("{")) {
                codeBlock = rawInput
            }
            outputLabel = "输出"
            if (outputObj != null && stdout == null && stderr == null) {
                resolvedOutput = str(outputObj, "output", "result", "text").ifBlank { resolvedOutput }
            }
        }
        else -> {
            if (inputObj != null) {
                val knownMap = linkedMapOf(
                    "title" to "标题", "name" to "名称", "description" to "说明", "summary" to "摘要",
                    "question" to "问题", "path" to "路径", "file_path" to "文件", "filePath" to "文件",
                    "url" to "链接", "command" to "命令", "status" to "状态", "message" to "消息",
                )
                var hasUnknownKey = false
                val it = inputObj.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    val label = knownMap[k]
                    val v = inputObj.opt(k)
                    if (label != null && v is String && v.isNotBlank()) {
                        fields.add(NativeLabeledField(label, v.trim()))
                    } else if (v != null && v !== JSONObject.NULL && k !in setOf("cwd")) {
                        hasUnknownKey = true
                    }
                }
                hasUnrecognized = hasUnknownKey || fields.isEmpty()
            } else if (rawInput.isNotBlank()) {
                fields.add(NativeLabeledField("参数", rawInput))
            }
            if (outputObj != null && stdout == null && stderr == null) {
                val unwrapped = str(outputObj, "result", "output", "text", "message")
                if (unwrapped.isNotBlank()) resolvedOutput = unwrapped
                else hasUnrecognized = true
            }
        }
    }

    if (resolvedOutput.isBlank() && rawInput.isBlank() && fields.isEmpty() && codeBlock.isBlank()) {
        resolvedOutput = detail.text
    }

    return NativeToolDetailPresentation(
        fields = fields,
        codeBlock = codeBlock,
        outputLabel = outputLabel,
        output = resolvedOutput,
        stdout = stdout,
        stderr = stderr,
        error = parsed.error.ifBlank { detail.error },
        hasUnrecognizedStructure = hasUnrecognized,
        rawInput = if (receipt) "" else rawInput,
        rawOutput = if (receipt) "" else rawOutput,
    )
}
