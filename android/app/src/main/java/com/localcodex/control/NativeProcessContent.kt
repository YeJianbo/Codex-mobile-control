// Compose adaptation of DSH disclosure/terminal rows and ZCode ToolCallBody /
// renderers/{edit,agent,EditInlineDiffContent}. Full source notices are bundled in licenses/.
package com.localcodex.control

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

data class ProcessStep(val title: String, val status: String)

private data class ProcessPresentation(
    val steps: List<ProcessStep> = emptyList(),
    val editFiles: List<NativeEditFileDetail> = emptyList(),
    val subagent: NativeSubagentDetail? = null,
    val toolDetail: NativeToolDetailPresentation? = null,
)

private fun processObject(value: String) = nativeParseJsonObject(value)
private fun JSONObject.value(key: String): String = opt(key)?.takeUnless { it === JSONObject.NULL }?.toString().orEmpty()

internal fun parsePlanSteps(text: String = "", inputJson: String = "", outputJson: String = ""): List<ProcessStep> {
    val input = processObject(inputJson)
    val output = processObject(outputJson)
    val raw = processObject(text)
    val plan = output?.optJSONArray("todos") ?: output?.optJSONArray("plan") ?: output?.optJSONArray("steps")
        ?: input?.optJSONArray("todos") ?: input?.optJSONArray("plan") ?: input?.optJSONArray("steps")
        ?: raw?.optJSONArray("todos") ?: raw?.optJSONArray("plan") ?: raw?.optJSONArray("steps")
    if (plan != null) {
        return (0 until plan.length()).mapNotNull { index ->
            val step = plan.optJSONObject(index) ?: return@mapNotNull null
            val title = step.value("content").ifBlank { step.value("step") }.ifBlank { step.value("title") }
            title.takeIf { it.isNotBlank() }?.let { ProcessStep(it, step.value("status")) }
        }
    }
    val lines = text.trim().lines().filter { it.isNotBlank() }
    val matches = lines.map { Regex("^\\s*(✓|进行中|跳过|失败|待开始)\\s+(.+)$").matchEntire(it) }
    if (matches.isNotEmpty() && matches.all { it != null }) {
        return matches.map { match ->
            val row = match!!
            ProcessStep(
                row.groupValues[2],
                when (row.groupValues[1]) {
                    "✓" -> "completed"
                    "进行中" -> "in_progress"
                    "跳过" -> "skipped"
                    "失败" -> "failed"
                    else -> "pending"
                }
            )
        }
    }
    return emptyList()
}

private fun buildProcessPresentation(detail: NativePreparedActivityDetail): ProcessPresentation {
    val entry = detail.entry
    val parsed = entry.parsed

    if (parsed.variant == NativeToolVariant.PLAN) {
        return ProcessPresentation(steps = parsePlanSteps(detail.text, parsed.input, parsed.output))
    }

    if (parsed.variant == NativeToolVariant.EDIT || parsed.variant == NativeToolVariant.WRITE ||
        entry.type == "file.changed" || entry.type == "diff.updated"
    ) {
        val editFiles = nativeExtractEditDetails(entry)
        if (editFiles.isNotEmpty()) {
            return ProcessPresentation(editFiles = editFiles)
        }
    }

    if (parsed.variant == NativeToolVariant.AGENT || parsed.subagent ||
        entry.type in setOf("subagent.started", "subagent.completed")
    ) {
        return ProcessPresentation(subagent = nativeParseSubagentDetail(detail))
    }

    return ProcessPresentation(toolDetail = nativePresentToolDetail(detail))
}

@Composable
internal fun NativeActivityChangeSheet(
    title: String,
    detail: NativePreparedActivityDetail?,
    threadId: String,
    vm: NativeViewModel?,
    onClose: () -> Unit,
) {
    val clipboard = LocalClipboardManager.current
    Sheet(title, onClose) {
        if (detail == null) {
            NativeRunningTitle("正在整理改动…", rememberNativeRunningPulse(true), fontSize = 14.sp)
            return@Sheet
        }
        val presentation by produceState<ProcessPresentation?>(null, detail) {
            value = withContext(Dispatchers.Default) { buildProcessPresentation(detail) }
        }
        val view = presentation
        if (view == null) {
            NativeRunningTitle("正在整理改动…", rememberNativeRunningPulse(true), fontSize = 14.sp)
            return@Sheet
        }
        val entry = detail.entry
        val parsed = entry.parsed
        val errorText = parsed.error.ifBlank { detail.error }
        val rawInput = parsed.input.ifBlank { detail.input }
        val rawOutput = parsed.output.ifBlank { detail.output }

        if (view.editFiles.isNotEmpty()) {
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                val copyPayload = detail.text.ifBlank { rawOutput.ifBlank { rawInput } }
                if (copyPayload.isNotBlank()) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = { clipboard.setText(AnnotatedString(copyPayload)) }) {
                            Text("复制", fontSize = 12.sp)
                        }
                    }
                }
                ProcessEditSection(
                    files = view.editFiles,
                    error = errorText,
                    rawInput = rawInput,
                    rawOutput = rawOutput,
                    entry = entry,
                    threadId = threadId,
                    vm = vm,
                    onCopy = { clipboard.setText(AnnotatedString(it)) },
                    allowCollapsedRaw = true,
                )
            }
        } else {
            NativeProcessContent(detail, threadId, vm)
            if (detail.text.isNotBlank() && errorText.isBlank()) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(onClick = { clipboard.setText(AnnotatedString(detail.text)) }) {
                        Text("复制", fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

@Composable
internal fun NativeProcessContent(detail: NativePreparedActivityDetail, threadId: String, vm: NativeViewModel? = null) {
    val entry = detail.entry
    val parsed = entry.parsed
    val presentation by produceState<ProcessPresentation?>(null, detail) {
        value = withContext(Dispatchers.Default) { buildProcessPresentation(detail) }
    }
    val view = presentation
    val clipboard = LocalClipboardManager.current

    Column(
        // A thought row carries its own 6dp gutter and its own disclosure, so the
        // process body must not indent it one step deeper than the tool rows.
        Modifier.fillMaxWidth().padding(if (entry.type == "reasoning.summary") PaddingValues(vertical = 6.dp) else PaddingValues(horizontal = 6.dp, vertical = 6.dp)),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        when {
            entry.type == "reasoning.summary" -> NativeReasoningBody(detail.text)
            entry.type == "context.compaction" -> NativeMarkdown(detail.text)
            parsed.variant == NativeToolVariant.PLAN && view != null && view.steps.isNotEmpty() -> {
                view.steps.forEach { step ->
                    Row(Modifier.fillMaxWidth()) {
                        val done = step.status in setOf("completed", "done")
                        val active = step.status in setOf("in_progress", "running")
                        val skipped = step.status == "skipped"
                        val failed = step.status in setOf("failed", "error")
                        Text(
                            when {
                                done -> "✓"
                                active -> "◉"
                                skipped -> "—"
                                failed -> "×"
                                else -> "○"
                            },
                            Modifier.width(24.dp),
                            color = when {
                                active -> MaterialTheme.colors.primary
                                failed -> AppColor.StatusError
                                else -> NativeMuted
                            },
                        )
                        Text(step.title, Modifier.weight(1f), fontSize = 14.sp, lineHeight = 22.sp)
                    }
                }
            }
            parsed.variant == NativeToolVariant.PLAN -> {
                NativeMarkdown(detail.text)
            }
            view != null && view.editFiles.isNotEmpty() -> {
                ProcessEditSection(
                    files = view.editFiles,
                    error = parsed.error.ifBlank { detail.error },
                    rawInput = parsed.input.ifBlank { detail.input },
                    rawOutput = parsed.output.ifBlank { detail.output },
                    entry = entry,
                    threadId = threadId,
                    vm = vm,
                    onCopy = { clipboard.setText(AnnotatedString(it)) },
                )
            }
            view?.subagent != null -> {
                ProcessSubagentSection(
                    subagent = view.subagent,
                    entryKey = entry.key,
                    vm = vm,
                    onCopy = { clipboard.setText(AnnotatedString(it)) },
                )
            }
            view?.toolDetail != null -> {
                ProcessStructuredToolSection(
                    detail = detail,
                    info = view.toolDetail,
                    threadId = threadId,
                    vm = vm,
                    onCopy = { clipboard.setText(AnnotatedString(it)) },
                )
            }
        }
    }
}

@Composable
private fun ProcessEditSection(
    files: List<NativeEditFileDetail>,
    error: String,
    rawInput: String,
    rawOutput: String,
    entry: NativeActivityItem,
    threadId: String,
    vm: NativeViewModel?,
    onCopy: (String) -> Unit,
    allowCollapsedRaw: Boolean = false,
) {
    Column(Modifier.fillMaxWidth().testTag("activityEditDetail"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        files.forEach { file ->
            Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val actionLabel = when (file.kind) {
                        NativeEditOpKind.ADD -> "新建"
                        NativeEditOpKind.DELETE -> "删除"
                        NativeEditOpKind.MOVE -> "移动"
                        NativeEditOpKind.WRITE -> "写入"
                        NativeEditOpKind.UPDATE -> "编辑"
                    }
                    Text(actionLabel, fontSize = 12.sp, color = NativeMuted)
                    val label = if (file.moveFrom != null) "${file.moveFrom} → ${file.path}" else file.path
                    if (vm != null && file.kind != NativeEditOpKind.DELETE) {
                        TextButton(
                            onClick = { vm.openOutput(file.path, entry.eventIds.firstOrNull().orEmpty(), threadId) },
                            contentPadding = PaddingValues(horizontal = 4.dp, vertical = 2.dp),
                            modifier = Modifier.weight(1f, fill = false),
                        ) {
                            Text(label, fontSize = 12.sp)
                        }
                    } else {
                        SelectionContainer(Modifier.weight(1f)) {
                            Text(label, fontSize = 12.sp, lineHeight = 18.sp)
                        }
                    }
                    ProcessDiffCounts(file.added, file.removed)
                }

                file.blocks.forEach { block ->
                    if (block.header.isNotBlank()) {
                        Text(block.header, fontSize = 11.sp, color = NativeMuted)
                    }
                    if (block.diffLines.isNotEmpty()) {
                        ProcessDiffLinesBlock(block.diffLines)
                    } else if (block.removedLines.isNotEmpty() || block.addedLines.isNotEmpty()) {
                        val synthetic = buildList {
                            block.removedLines.forEach { add(NativeDiffLine(NativeDiffLineKind.REMOVE, it)) }
                            block.addedLines.forEach { add(NativeDiffLine(NativeDiffLineKind.ADD, it)) }
                        }
                        ProcessDiffLinesBlock(synthetic)
                    } else if (block.content.isNotBlank()) {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text("正文", fontSize = 12.sp, color = NativeMuted)
                            TextButton(onClick = { onCopy(block.content) }) { Text("复制", fontSize = 12.sp) }
                        }
                        ProcessOutput("", block.content)
                    }
                }
            }
        }

        if (error.isNotBlank()) ProcessOutput("错误", error)

        val hasReadableContent = files.any { it.blocks.isNotEmpty() }
        if ((allowCollapsedRaw || !hasReadableContent) && (rawInput.isNotBlank() || rawOutput.isNotBlank())) {
            ProcessCollapsibleRaw(entry.key, rawInput, rawOutput, onCopy)
        }
    }
}

@Composable
private fun ProcessDiffCounts(added: Int?, removed: Int?) {
    if (added == null && removed == null) return
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        if (added != null && (added > 0 || (removed ?: 0) == 0)) {
            Text("+$added", fontSize = 11.sp, fontFamily = FontFamily.Monospace, color = AppColor.StatusOk)
        }
        if (removed != null && removed > 0) {
            Text("-$removed", fontSize = 11.sp, fontFamily = FontFamily.Monospace, color = AppColor.StatusError)
        }
    }
}

@Composable
private fun ProcessDiffLinesBlock(lines: List<NativeDiffLine>) {
    var visibleCount by remember(lines) { mutableStateOf(160) }
    val shown = lines.take(visibleCount)
    Column(
        Modifier
            .fillMaxWidth()
            .clip(Radius.Inset)
            .background(NativeWash)
            .padding(vertical = 4.dp)
            .horizontalScroll(rememberScrollState()),
    ) {
        shown.forEach { line ->
            val bg = when (line.kind) {
                NativeDiffLineKind.ADD -> AppColor.StatusOk.copy(alpha = 0.10f)
                NativeDiffLineKind.REMOVE -> AppColor.StatusError.copy(alpha = 0.10f)
                else -> Color.Transparent
            }
            val prefix = when (line.kind) {
                NativeDiffLineKind.ADD -> "+ "
                NativeDiffLineKind.REMOVE -> "- "
                NativeDiffLineKind.HUNK -> ""
                NativeDiffLineKind.CONTEXT -> "  "
            }
            val color = when (line.kind) {
                NativeDiffLineKind.ADD -> AppColor.StatusOk
                NativeDiffLineKind.REMOVE -> AppColor.StatusError
                NativeDiffLineKind.HUNK -> NativeMuted
                NativeDiffLineKind.CONTEXT -> NativeInk
            }
            SelectionContainer {
                Text(
                    text = prefix + line.text,
                    modifier = Modifier.fillMaxWidth().background(bg).padding(horizontal = 8.dp, vertical = 1.dp),
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    lineHeight = 18.sp,
                    color = color,
                )
            }
        }
        if (visibleCount < lines.size) {
            TextButton(onClick = { visibleCount += 160 }) {
                Text("显示更多（剩余 ${lines.size - visibleCount} 行）", fontSize = 12.sp)
            }
        }
    }
}

@Composable
private fun ProcessSubagentSection(
    subagent: NativeSubagentDetail,
    entryKey: String,
    vm: NativeViewModel?,
    onCopy: (String) -> Unit,
) {
    LaunchedEffect(vm, subagent.childThreadId, vm?.uiForeground, vm?.state?.connected) {
        if (vm != null && vm.uiForeground && vm.state.connected && subagent.childThreadId.isNotBlank())
            vm.watchHuddleWork(subagent.childThreadId)
    }
    Column(Modifier.fillMaxWidth().testTag("activitySubagentDetail"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        vm?.huddleMemberFor(subagent.childThreadId)?.let { huddle ->
            if (huddle.name.isNotBlank()) ProcessMetadata("名称", huddle.name)
            if (huddle.charter.isNotBlank()) ProcessMetadata("职责", huddle.charter)
            huddle.externalMail.forEach { ProcessMetadata("往来", it) }
            huddle.currentWork?.let { ProcessMetadata("当前工作", it) }
            if (huddle.activityLabel.isNotBlank() && huddle.activityLabel != huddle.currentWork)
                ProcessMetadata("最近动作", huddle.activityLabel)
            if (huddle.files.isNotEmpty()) ProcessMetadata("涉及文件", huddle.files.joinToString("、"))
            if (huddle.initiatorLabel.isNotBlank()) ProcessMetadata("发起人", huddle.initiatorLabel)
            if (huddle.status.isNotBlank() && subagent.statusLabel.isBlank()) ProcessMetadata("实时状态", nativeHuddleStatusLabel(huddle.status))
        }
        if (subagent.role.isNotBlank()) ProcessMetadata("角色", subagent.role)
        if (subagent.taskSummary.isNotBlank()) ProcessOutput("任务", subagent.taskSummary)
        val modelAndEffort = listOf(subagent.model, subagent.effort).filter { it.isNotBlank() }.joinToString(" · ")
        if (modelAndEffort.isNotBlank()) ProcessMetadata("模型", modelAndEffort)
        if (subagent.statusLabel.isNotBlank()) ProcessMetadata("状态", subagent.statusLabel)
        if (subagent.childThreadId.isNotBlank() && vm != null) {
            TextButton(onClick = { vm.openThreadById(subagent.childThreadId) }) {
                Text("查看子会话")
            }
        }
        if (subagent.error.isNotBlank()) ProcessOutput("错误", subagent.error)
        if (subagent.result.isNotBlank()) {
            Column(Modifier.fillMaxWidth().testTag("activitySubagentResult"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("结果", fontSize = 12.sp, color = NativeMuted)
                    TextButton(onClick = { onCopy(subagent.result) }) { Text("复制", fontSize = 12.sp) }
                }
                ProcessOutput("", subagent.result)
            }
        }
        if (subagent.rawInput.isNotBlank() || subagent.rawOutput.isNotBlank()) {
            ProcessCollapsibleRaw(entryKey, subagent.rawInput, subagent.rawOutput, onCopy)
        }
    }
}

@Composable
private fun ProcessStructuredToolSection(
    detail: NativePreparedActivityDetail,
    info: NativeToolDetailPresentation,
    threadId: String,
    vm: NativeViewModel?,
    onCopy: (String) -> Unit,
) {
    val entry = detail.entry
    val parsed = entry.parsed

    if (parsed.variant == NativeToolVariant.BASH && parsed.command.isNotBlank()) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            SelectionContainer(Modifier.weight(1f)) {
                Text("$ ${parsed.command}", fontFamily = FontFamily.Monospace, fontSize = 13.sp, lineHeight = 21.sp)
            }
            TextButton(onClick = { onCopy(parsed.command) }) { Text("复制") }
        }
    } else if (parsed.variant == NativeToolVariant.READ) {
        val path = parsed.filePath ?: parsed.fileTargets.firstOrNull()
        if (!path.isNullOrBlank()) {
            if (vm != null) {
                TextButton(onClick = { vm.openOutput(path, entry.eventIds.firstOrNull().orEmpty(), threadId) }) {
                    Text(path)
                }
            } else {
                ProcessMetadata("文件", path)
            }
        }
    }

    info.fields.forEach { field ->
        ProcessMetadata(field.label, field.value, monospace = field.monospace)
    }

    if (info.codeBlock.isNotBlank()) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text("代码", fontSize = 12.sp, color = NativeMuted)
            TextButton(onClick = { onCopy(info.codeBlock) }) { Text("复制", fontSize = 12.sp) }
        }
        ProcessOutput("", info.codeBlock)
    }

    if (info.error.isNotBlank()) ProcessOutput("错误", info.error)

    if (info.stdout != null || info.stderr != null) {
        info.stdout?.takeIf { it.isNotBlank() }?.let { ProcessOutput("标准输出", it) }
        info.stderr?.takeIf { it.isNotBlank() }?.let { ProcessOutput("错误输出", it) }
    } else if (detail.text.contains("![查看图片]") && vm != null) {
        NativeRichText(vm, detail.text, ChatEvent("tool.completed", threadId, eventId = entry.eventIds.firstOrNull().orEmpty()))
    } else if (info.output.isNotBlank()) {
        ProcessOutput(info.outputLabel, info.output)
    }

    if (info.hasUnrecognizedStructure && (info.rawInput.isNotBlank() || info.rawOutput.isNotBlank())) {
        ProcessCollapsibleRaw(entry.key, info.rawInput, info.rawOutput, onCopy)
    }
}

@Composable
private fun ProcessCollapsibleRaw(
    keyId: String,
    rawInput: String,
    rawOutput: String,
    onCopy: (String) -> Unit,
) {
    var open by remember(keyId) { mutableStateOf(false) }
    val combined = listOfNotNull(
        rawInput.takeIf { it.isNotBlank() }?.let { "输入：\n$it" },
        rawOutput.takeIf { it.isNotBlank() }?.let { "输出：\n$it" },
    ).joinToString("\n\n")
    if (combined.isBlank()) return
    Row(
        Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TextButton(onClick = { open = !open }, modifier = Modifier.testTag("activityRawToggle")) {
            Text(if (open) "收起原始详情" else "原始详情", fontSize = 12.sp)
        }
        if (open) {
            TextButton(onClick = { onCopy(combined) }) {
                Text("复制", fontSize = 12.sp)
            }
        }
    }
    if (open) {
        Box(Modifier.fillMaxWidth().testTag("activityRawBody")) {
            ProcessOutput("", combined)
        }
    }
}

@Composable
private fun ProcessMetadata(label: String, value: String, monospace: Boolean = false) {
    if (value.isBlank()) return
    Row(Modifier.fillMaxWidth()) {
        Text(label, Modifier.width(52.dp), fontSize = 12.sp, color = NativeMuted)
        SelectionContainer(Modifier.weight(1f)) {
            Text(
                value,
                fontSize = 12.sp,
                lineHeight = 19.sp,
                fontFamily = if (monospace) FontFamily.Monospace else FontFamily.Default,
            )
        }
    }
}

@Composable
private fun ProcessOutput(label: String, value: String) {
    if (value.isBlank()) return
    var visible by remember(value) { mutableStateOf(16000) }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (label.isNotBlank()) Text(label, fontSize = 12.sp, color = NativeMuted)
        SelectionContainer {
            Text(
                value.take(visible),
                Modifier.fillMaxWidth().heightIn(max = 260.dp).verticalScroll(rememberScrollState()),
                fontFamily = FontFamily.Monospace,
                fontSize = 12.sp,
                lineHeight = 19.sp,
            )
        }
        if (visible < value.length) {
            TextButton(onClick = { visible += 16000 }) { Text("显示更多") }
        }
    }
}
