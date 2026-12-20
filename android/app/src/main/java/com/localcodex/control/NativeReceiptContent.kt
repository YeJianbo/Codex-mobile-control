package com.localcodex.control

internal data class NativeReceiptContent(val summary: String, val metadata: String)

internal data class NativeBatchMember(val name:String,val state:String,val summary:String)
internal data class NativeBatchContent(val members:List<NativeBatchMember>,val prose:String)

// Older histories can carry the gateway's batch envelope as a user input.
// Require the matching acknowledgement so quoted titles and ordinary prose stay user messages.
private val batchHeader=Regex("""^子代理批次(已完成|执行失败|已停止)\n批次：(\S+)\n回执：(cross-batch-[0-9a-f]{64})\n版本：(\w{16})\n""")
private const val batchAckPrefix="如本会话提供 cross_harness_ack 工具，确认回执："

internal fun ChatEvent.normalizeBatchReceipt():ChatEvent{
    if(type!="user.message"||!text.startsWith("子代理批次")||images.isNotEmpty()||uploads.isNotEmpty()||attachments.isNotEmpty())return this
    val raw=text.replace("\r\n","\n").trimEnd()
    val (state,batch,receipt,version)=batchHeader.find(raw)?.destructured?:return this
    val ack="""${batchAckPrefix}cross_harness_ack({ receiptId: "$receipt", version: "$version" })"""
    if(raw.substringAfterLast('\n')!=ack)return this
    val status=when(state){"已完成"->"ok";"已停止"->"cancelled";else->"error"}
    return copy(type="tool.completed",itemId="subagent-batch:$batch",title=raw.substringBefore('\n'),
        status=status,text="",detail=raw.substringAfter('\n').substringBeforeLast('\n'),
        messageSource=NativeMessageSource("thread","子代理批次",batch))
}

// Only parse the gateway's numbered receipt rows. A member's own result may
// contain colons, middle dots or code, so keep everything after the state.
private val nativeBatchRow=Regex("""^#(\d+)\s+([^·]*)·(completed|failed|interrupted|cancelled|pending|queued|starting|running|unknown)(?:\[([^\]]+)])?(?:[：:](.*))?$""")

internal fun nativeBatchContent(summary:String):NativeBatchContent{
    val members=mutableListOf<NativeBatchMember>()
    val prose=mutableListOf<String>()
    var fenced=false
    for(line in summary.lineSequence()){
        val trimmed=line.trim()
        if(nativeReceiptFenceLine(trimmed))fenced=!fenced
        val row=if(fenced)null else nativeBatchRow.matchEntire(trimmed)
        if(row==null){prose.add(line);continue}
        val (number,label,state,evidence,body)=row.destructured
        val summary=if(evidence.isBlank())body.trim() else "[$evidence] ${body.trim()}".trimEnd()
        members+=NativeBatchMember(nativeCleanReceiptAgentName(label).ifBlank{"成员 $number"},state,summary)
    }
    return NativeBatchContent(members,prose.joinToString("\n").trim())
}

// Server receipt shapes (messageSource.ts / index.ts notifyParent /
// followupQueue.ts): a labeled header (子任务/轮次 or 批次/回执/版本, plus
// optional 错误/成员 lines), an optional 结果摘要： section, then one system
// instruction line. Merged wakes repeat that per ### heading block. Only a
// segment carrying those markers is treated as a labeled receipt; anything
// else (plain Markdown, code, a native notification's own prose) is kept
// verbatim as summary, so body text is never deleted by prefix guessing.
private val nativeReceiptTitles = listOf(
    "子代理已完成", "子代理执行失败", "子代理已停止", "子代理等待审批", "子代理写租约冲突",
    "子代理批次已完成", "子代理批次执行失败", "子代理批次已停止",
    "批次已完成", "批次执行失败", "批次已停止",
)
private val nativeReceiptTechnicalPrefixes = listOf(
    "子任务会话：", "子任务会话:", "子任务：", "子任务:",
    "轮次：", "轮次:", "批次：", "批次:", "回执：", "回执:",
    "版本：", "版本:", "模型：", "模型:", "最近模型活动（网关本地时间）",
)
private val nativeReceiptSummaryPrefixes = listOf("错误：", "错误:", "成员：", "成员:", "错误信息：", "错误信息:")
private const val nativeReceiptResumedLine = "已自动接续父任务"

private enum class NativeReceiptPhase { HEADER, SUMMARY, BODY, AFTER }

private fun nativeReceiptFenceLine(trimmed: String) =
    trimmed.startsWith("```") || trimmed.startsWith("~~~")

private fun nativeReceiptTitleLine(trimmed: String): Boolean {
    if (trimmed.startsWith("子代理结果 · ")) return true
    return nativeReceiptTitles.any { title ->
        trimmed == title || trimmed.startsWith("$title：") || trimmed.startsWith("$title:")
    }
}

// Merged subheading emitted by the server: `### 子代理已完成 1`.
private fun nativeReceiptMergedHeading(trimmed: String): Boolean {
    if (!trimmed.startsWith("### ")) return false
    val rest = trimmed.removePrefix("### ").trim()
    if (rest.startsWith("子代理结果 ")) return true
    return nativeReceiptTitles.any { title -> rest == title || rest.startsWith("$title ") }
}

// Raw (pre-merge) separator from followupQueue.mergedInternalText.
private fun nativeReceiptBlockSeparator(trimmed: String) =
    trimmed.startsWith("--- 结果 ") && trimmed.endsWith(" ---")

private fun nativeReceiptInstructionLine(trimmed: String) =
    trimmed.startsWith("请用状态/读取工具按任务 ID ") ||
        trimmed.startsWith("完整结果用 cross_harness_wait({") || trimmed.startsWith(batchAckPrefix)

private fun nativeReceiptTruncationLine(trimmed: String) =
    trimmed.startsWith("…（") && trimmed.contains("摘要已截断")

private fun nativeReceiptSummaryMarker(trimmed: String): String? =
    listOf("结果摘要：", "结果摘要:").firstOrNull { trimmed.startsWith(it) }

/** Whether a segment carries labeled-receipt markers outside fenced code. */
private fun nativeReceiptLabeledSegment(lines: List<String>): Boolean {
    var inFence = false
    var task = false
    var round = false
    var batch = false
    var receipt = false
    for (line in lines) {
        val trimmed = line.trim()
        if (nativeReceiptFenceLine(trimmed)) {
            inFence = !inFence
            continue
        }
        if (inFence || trimmed.isEmpty()) continue
        if (nativeReceiptSummaryMarker(trimmed) != null || trimmed == nativeReceiptResumedLine) return true
        task = task || trimmed.startsWith("子任务：") || trimmed.startsWith("子任务:")
        round = round || trimmed.startsWith("轮次：") || trimmed.startsWith("轮次:")
        batch = batch || trimmed.startsWith("批次：") || trimmed.startsWith("批次:")
        receipt = receipt || trimmed.startsWith("回执：") || trimmed.startsWith("回执:")
        if ((task && round) || (batch && receipt)) return true
    }
    return false
}

internal fun nativeReceiptContent(event: ChatEvent): NativeReceiptContent {
    val raw = nativeSubagentReceiptResult(event)
    if (raw.isBlank()) return NativeReceiptContent("", "")
    if ("子任务" !in raw && "批次" !in raw && "结果摘要" !in raw && nativeReceiptResumedLine !in raw)
        return NativeReceiptContent(raw, "")
    val lines = raw.replace("\r\n", "\n").replace('\r', '\n').split('\n')

    // Split into blocks at merged headings/separators (kept as the first
    // summary line of their block); headings inside fenced code stay prose.
    val segments = mutableListOf<MutableList<String>>()
    var current = mutableListOf<String>()
    var splitFence = false
    for (line in lines) {
        val trimmed = line.trim()
        if (splitFence) {
            current.add(line)
            if (nativeReceiptFenceLine(trimmed)) splitFence = false
            continue
        }
        if (nativeReceiptFenceLine(trimmed)) {
            splitFence = true
            current.add(line)
            continue
        }
        if (nativeReceiptMergedHeading(trimmed) || nativeReceiptBlockSeparator(trimmed)) {
            segments.add(current)
            current = mutableListOf(line)
        } else {
            current.add(line)
        }
    }
    segments.add(current)

    val summary = mutableListOf<String>()
    val metadata = mutableListOf<String>()
    for (segment in segments) {
        if (segment.isEmpty()) continue
        if (!nativeReceiptLabeledSegment(segment)) {
            summary.addAll(segment)
            continue
        }
        var phase = NativeReceiptPhase.HEADER
        var inFence = false
        var atBlockStart = true
        for (line in segment) {
            val trimmed = line.trim()
            if (inFence) {
                if (phase == NativeReceiptPhase.AFTER) metadata.add(trimmed) else summary.add(line)
                if (nativeReceiptFenceLine(trimmed)) inFence = false
                continue
            }
            if (trimmed.isEmpty()) {
                if (phase == NativeReceiptPhase.SUMMARY || phase == NativeReceiptPhase.BODY) summary.add(line)
                continue
            }
            if (nativeReceiptFenceLine(trimmed)) {
                if (phase == NativeReceiptPhase.HEADER) phase = NativeReceiptPhase.BODY
                inFence = true
                if (phase == NativeReceiptPhase.AFTER) metadata.add(trimmed) else summary.add(line)
                atBlockStart = false
                continue
            }
            if (nativeReceiptMergedHeading(trimmed) || nativeReceiptBlockSeparator(trimmed)) {
                summary.add(line)
                phase = NativeReceiptPhase.HEADER
                atBlockStart = true
                continue
            }
            if (nativeReceiptInstructionLine(trimmed)) {
                phase = NativeReceiptPhase.AFTER
                atBlockStart = false
                continue
            }
            if (nativeReceiptTruncationLine(trimmed) || trimmed == nativeReceiptResumedLine) {
                if (nativeReceiptTruncationLine(trimmed)) summary.add("（摘要已截断）")
                atBlockStart = false
                continue
            }
            when (phase) {
                NativeReceiptPhase.HEADER -> {
                    val marker = nativeReceiptSummaryMarker(trimmed)
                    when {
                        // The receipt's own title line repeats the card
                        // heading the UI already shows; it is not body text.
                        atBlockStart && nativeReceiptTitleLine(trimmed) -> Unit
                        marker != null -> {
                            phase = NativeReceiptPhase.SUMMARY
                            val inline = trimmed.removePrefix(marker).trim()
                            if (inline.isNotBlank()) summary.add(inline)
                        }
                        // 错误/成员汇总 are useful prose, not technical ids.
                        nativeReceiptSummaryPrefixes.any { trimmed.startsWith(it) } -> summary.add(line)
                        nativeReceiptTechnicalPrefixes.any { trimmed.startsWith(it) } -> metadata.add(trimmed)
                        else -> {
                            phase = NativeReceiptPhase.BODY
                            summary.add(line)
                        }
                    }
                }
                NativeReceiptPhase.SUMMARY, NativeReceiptPhase.BODY -> summary.add(line)
                NativeReceiptPhase.AFTER -> metadata.add(trimmed)
            }
            atBlockStart = false
        }
    }
    return NativeReceiptContent(
        summary.joinToString("\n").trim(),
        metadata.joinToString("\n").trim(),
    )
}
