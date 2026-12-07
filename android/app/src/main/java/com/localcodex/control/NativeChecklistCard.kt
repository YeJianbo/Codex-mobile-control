package com.localcodex.control

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material.MaterialTheme
import androidx.compose.material.Surface
import androidx.compose.material.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * The turn's checklist, inline in the transcript.
 *
 * It renders where the turn's first plan event sits and scrolls with the
 * messages: a dock above the composer permanently took input space and stayed
 * visible after the turn had scrolled away. A later snapshot of the same turn
 * replaces this card's content in place — same key, same position, no scroll
 * request — so the list updating does not move the viewport.
 *
 * The collapsed header is the whole card by default and carries the progress
 * and current step; the body expands in place. The caller owns the expanded
 * state: finishing a turn renames the block key and moves the card from a
 * message row into the completed-turn header row, so the state cannot live in
 * the lazy row if it is to survive that move.
 */
@Composable
internal fun NativeChecklistCard(steps: List<ProcessStep>, expanded: Boolean, onToggle: () -> Unit, modifier: Modifier = Modifier) {
    if (steps.isEmpty()) return
    val summary = remember(steps) { nativeChecklistSummary(steps) }
    Surface(
        modifier.fillMaxWidth().padding(vertical = 3.dp).testTag("checklistCard"),
        shape = Radius.Composer,
        color = NativeWash,
    ) {
        Column {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 44.dp).clip(Radius.Composer)
                    .clickable(onClick = onToggle)
                    .padding(horizontal = 16.dp, vertical = 6.dp)
                    .testTag("checklistHeader"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    summary.label,
                    Modifier.weight(1f).testTag("checklistSummary"),
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                ModernIcon(
                    R.drawable.ic_lucide_chevron_right,
                    if (expanded) "收起清单" else "展开清单",
                    Modifier.size(16.dp).graphicsLayer { rotationZ = if (expanded) 90f else 0f },
                    NativeMuted,
                )
            }
            AnimatedVisibility(expanded, enter = nativeDisclosureEnter(), exit = nativeDisclosureExit()) {
                Column(
                    Modifier.padding(start = 16.dp, end = 16.dp, bottom = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    steps.forEachIndexed { index, step ->
                        NativeChecklistRow(index, step)
                    }
                }
            }
        }
    }
}

/**
 * Collapsed header text. The done/failed counts and the current step come from
 * the same list the body renders, so one snapshot can never show a header that
 * disagrees with its rows.
 */
internal data class NativeChecklistHeader(val done: Int, val total: Int, val failed: Int, val current: String) {
    val label: String get() = buildString {
        append("清单 $done/$total")
        if (failed > 0) append(" · $failed 项失败")
        if (current.isNotBlank()) append(" · $current")
    }
}

internal fun nativeChecklistSummary(steps: List<ProcessStep>): NativeChecklistHeader {
    val done = steps.count { it.status in NativeChecklistDone }
    val failed = steps.count { it.status in NativeChecklistFailed }
    val current = steps.firstOrNull { it.status in NativeChecklistActive }?.title
        ?: steps.firstOrNull { it.status == "pending" }?.title
        ?: steps.lastOrNull()?.title.orEmpty()
    return NativeChecklistHeader(done, steps.size, failed, current)
}

private val NativeChecklistDone = setOf("completed", "done")
private val NativeChecklistActive = setOf("in_progress", "running")
private val NativeChecklistFailed = setOf("failed", "error")

@Composable
private fun NativeChecklistRow(index: Int, step: ProcessStep) {
    val done = step.status in NativeChecklistDone
    val active = step.status in NativeChecklistActive
    val skipped = step.status == "skipped"
    val failed = step.status in NativeChecklistFailed
    Row(
        Modifier.fillMaxWidth().testTag("checklistStep").testTag("checklistStep$index"),
        verticalAlignment = Alignment.Top,
    ) {
        Text(
            when {
                done -> "✓"
                active -> "◉"
                skipped -> "—"
                failed -> "×"
                else -> "○"
            },
            Modifier.width(22.dp),
            fontSize = 13.sp,
            color = when {
                active -> MaterialTheme.colors.primary
                failed -> AppColor.StatusError
                else -> NativeMuted
            },
        )
        Text(
            step.title,
            Modifier.weight(1f).testTag(if (index == 0) "checklistStepTitle" else "checklistStepTitle$index"),
            fontSize = 13.sp,
            lineHeight = 19.sp,
            color = if (done || skipped) NativeMuted else NativeInk,
        )
    }
}
