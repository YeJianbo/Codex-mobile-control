package com.localcodex.control

import java.time.Instant

/**
 * One plan snapshot inside a turn, plus the identity used to order snapshots
 * that arrive out of order after a reconnect.
 */
internal data class NativeChecklistSnapshot(
    val turnScope: String,
    val steps: List<ProcessStep>,
    /** Monotonic per turn: event time first, arrival order breaks ties. */
    val order: Long,
    /** An explicit empty snapshot clears the turn's checklist. */
    val cleared: Boolean = false,
)

/**
 * Resolve the turn each event belongs to.
 *
 * The checklist is scoped to a turn, never to the thread. A turn opens at a
 * user prompt (`turn.started` confirms it) and closes at `turn.completed`; a
 * steer bubble is part of the running turn and does not open a new one.
 *
 * Harnesses are inconsistent about turn ids: Codex publishes `plan.updated`
 * with a turn id while the prompt row may not carry one, and ZCode's history
 * projection ids both. Treating an id as a separate scope would split one turn
 * into two cards, so the first id seen inside an open turn is aliased to that
 * turn's scope and every later event joins it. An id that arrives with no open
 * turn opens its own scope.
 *
 * Returned list is aligned with the input, so callers can look up the scope of
 * any event without walking the stream twice.
 */
internal fun nativeChecklistTurnScopes(events: List<ChatEvent>, threadId: String): List<String> {
    var open = ""
    var promptSeq = 0
    val aliases = HashMap<String, String>()
    val scopes = ArrayList<String>(events.size)
    events.forEachIndexed { index, event ->
        val turnId = event.turnId.trim()
        when {
            event.type == "user.message" && !event.steer -> {
                open = "prompt:${event.eventId.ifBlank { event.itemId.ifBlank { index.toString() } }}#$promptSeq"
                promptSeq++
            }
            event.type == "turn.started" && open.isBlank() -> {
                open = if (turnId.isNotBlank()) "turn:$turnId" else "turn:$index"
                if (turnId.isNotBlank()) aliases[turnId] = open
            }
        }
        val scope = when {
            turnId.isNotBlank() && aliases.containsKey(turnId) -> aliases.getValue(turnId)
            turnId.isNotBlank() && open.isNotBlank() -> {
                aliases[turnId] = open
                open
            }
            turnId.isNotBlank() -> "turn:$turnId"
            else -> open
        }
        scopes.add(scope)
        if (event.type == "turn.completed") open = ""
    }
    return scopes
}

/**
 * Latest checklist state per turn scope.
 *
 * Ordering is by (event time, arrival index): a reconnect replays older events
 * after newer ones, and the older snapshot must not roll the list back. A
 * payload that parses to no steps is treated as damaged and ignored, keeping the
 * last good list; only an explicit empty `todos`/`plan`/`steps` array clears it.
 */
internal fun nativeChecklistSnapshots(events: List<ChatEvent>, threadId: String): Map<String, NativeChecklistSnapshot> {
    if (events.isEmpty()) return emptyMap()
    val scopes = nativeChecklistTurnScopes(events, threadId)
    val latest = LinkedHashMap<String, NativeChecklistSnapshot>()
    events.forEachIndexed { index, event ->
        if (event.threadId != threadId) return@forEachIndexed
        val scope = scopes[index]
        if (scope.isBlank()) return@forEachIndexed
        val snapshot = nativeChecklistSnapshot(event, scope, index) ?: return@forEachIndexed
        val previous = latest[scope]
        if (previous == null || snapshot.order >= previous.order) latest[scope] = snapshot
    }
    return latest
}

/**
 * The block that should carry a turn's card: the first block holding any plan
 * event of that turn. Later updates replace the card's content in place, so one
 * turn never shows two cards.
 */
internal fun nativeChecklistAnchors(events: List<ChatEvent>, threadId: String): Map<String, String> {
    if (events.isEmpty()) return emptyMap()
    val scopes = nativeChecklistTurnScopes(events, threadId)
    val anchors = LinkedHashMap<String, String>()
    events.forEachIndexed { index, event ->
        if (event.threadId != threadId) return@forEachIndexed
        if (!nativeChecklistCarriesPlan(event)) return@forEachIndexed
        val scope = scopes[index]
        if (scope.isBlank() || anchors.containsKey(scope)) return@forEachIndexed
        anchors[scope] = event.eventId.ifBlank { "plan:$scope:$index" }
    }
    return anchors
}

/** An event that carries a plan payload, or an explicit empty one. */
internal fun nativeChecklistCarriesPlan(event: ChatEvent): Boolean =
    event.type == "plan.updated" || event.activityPlan.isNotBlank() ||
        event.toolName == "update_steps" || event.toolName == "TodoWrite"

internal fun nativeChecklistSnapshot(event: ChatEvent, turnScope: String, arrival: Int): NativeChecklistSnapshot? {
    if (!nativeChecklistCarriesPlan(event)) return null
    val raw = event.activityPlan.ifBlank { event.text.ifBlank { event.detail } }
    if (raw.isBlank() && event.toolDetails.isBlank() && event.command.isBlank()) return null
    val steps = parsePlanSteps(
        text = raw,
        inputJson = event.detail.ifBlank { event.command },
        outputJson = event.toolDetails,
    )
    val explicitEmpty = steps.isEmpty() && nativeEmptyPlanPayload(raw)
    // A damaged fragment is not an empty snapshot: keep the last good list
    // instead of wiping the card because one payload failed to parse.
    if (steps.isEmpty() && !explicitEmpty) return null
    return NativeChecklistSnapshot(
        turnScope = turnScope,
        steps = steps,
        order = nativeChecklistOrder(event, arrival),
        cleared = explicitEmpty,
    )
}

/**
 * Does this payload say "no todo items" rather than "I could not parse it"?
 * An empty `todos`/`plan`/`steps` array is a real clear; arbitrary text is not.
 */
internal fun nativeEmptyPlanPayload(raw: String): Boolean {
    val parsed = nativeParseJsonObject(raw) ?: return false
    for (key in listOf("todos", "plan", "steps")) {
        val value = parsed.optJSONArray(key) ?: continue
        return value.length() == 0
    }
    return false
}

/**
 * Sort key for snapshots. A timestamped snapshot always outranks an untimed
 * one; arrival order breaks ties so two events in the same millisecond keep
 * stream order.
 */
internal fun nativeChecklistOrder(event: ChatEvent, arrival: Int): Long {
    val at = runCatching { Instant.parse(event.createdAt).toEpochMilli() }.getOrNull() ?: 0L
    return if (at > 0) at * 1000 + arrival.coerceAtMost(999) else arrival.toLong()
}
