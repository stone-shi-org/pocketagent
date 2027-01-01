package com.shifamily.pocketagent.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.math.max
import kotlin.math.min

// ---- Native Autocomplete Impression Tracker & Batched Async Metrics Collector (PA-460 / PA-246) ----

object NativeAutocompleteMetricsConstants {
    const val SHOWN_DWELL_MS: Long = 300L
    const val TYPED_THROUGH_MIN_CHARS: Int = 3
    const val FLUSH_INTERVAL_MS: Long = 30_000L
    const val MAX_QUEUE_SIZE: Int = 200
    const val MAX_BATCH_EVENTS: Int = 200
    const val MAX_SERIALIZED_BATCH_BYTES: Int = 60 * 1024
    const val MAX_CLIENT_TEXT_CHARS: Int = 4_000
}

enum class NativeAutocompleteClientOutcome(val wireValue: String) {
    SHOWN("shown"),
    ACCEPTED_FULL("accepted_full"),
    ACCEPTED_PARTIAL("accepted_partial"),
    DISMISSED("dismissed"),
    TYPED_THROUGH("typed_through"),
    DIVERGED("diverged"),
}

data class NativeAutocompleteMetricEventInput(
    val ts: Long,
    val requestId: String? = null,
    val surface: String = "prompt",
    val source: NativeAutocompleteSource,
    val modelId: String? = null,
    val wireMode: NativePromptCompletionWireMode? = null,
    val device: NativeAutocompleteDevice,
    val contextLevel: NativeAutocompleteContextLevel = NativeAutocompleteContextLevel.BASIC,
    val outcome: NativeAutocompleteClientOutcome,
    val suggestionChars: Int = 0,
    val suggestionWords: Int = 0,
    val typedPrefixChars: Int = 0,
    val visibleMs: Int? = null,
    val acceptAfterMs: Int? = null,
    val acceptedChars: Int = 0,
    val typedThroughChars: Int = 0,
    val latencyMs: Int? = null,
    val alreadyCountedShown: Boolean? = null,
    val typedText: String? = null,
    val suggestionText: String? = null,
) {
    fun strippingOptionalText(): NativeAutocompleteMetricEventInput =
        copy(typedText = null, suggestionText = null)

    fun toJsonObject(): JsonObject = buildJsonObject {
        put("ts", ts)
        if (requestId != null) put("requestId", requestId)
        put("surface", surface)
        put("source", source.wireValue)
        if (modelId != null) put("modelId", modelId)
        if (wireMode != null) put("wireMode", wireMode.wireValue)
        put("device", device.wireValue)
        put("contextLevel", contextLevel.wireValue)
        put("outcome", outcome.wireValue)
        put("suggestionChars", max(0, suggestionChars))
        put("suggestionWords", max(0, suggestionWords))
        put("typedPrefixChars", max(0, typedPrefixChars))
        if (visibleMs != null) put("visibleMs", max(0, visibleMs))
        if (acceptAfterMs != null) put("acceptAfterMs", max(0, acceptAfterMs))
        put("acceptedChars", max(0, acceptedChars))
        put("typedThroughChars", max(0, typedThroughChars))
        if (latencyMs != null) put("latencyMs", max(0, latencyMs))
        if (alreadyCountedShown == true) put("alreadyCountedShown", true)
        if (typedText != null) put("typedText", typedText)
        if (suggestionText != null) put("suggestionText", suggestionText)
    }

    companion object {
        private val json = Json { encodeDefaults = false }

        fun encodeBatchJson(events: List<NativeAutocompleteMetricEventInput>): String {
            val root = buildJsonObject {
                put("events", buildJsonArray { events.forEach { add(it.toJsonObject()) } })
            }
            return json.encodeToString(root)
        }
    }
}

class NativeAutocompleteImpressionTracker(
    private val surface: String = "prompt",
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val getIncludeText: () -> Boolean = { false },
    private val enqueueEvent: (NativeAutocompleteMetricEventInput) -> Unit,
) {
    private data class ActiveImpression(
        val source: NativeAutocompleteSource,
        val modelId: String?,
        val wireMode: NativePromptCompletionWireMode?,
        val requestId: String?,
        val latencyMs: Int?,
        var device: NativeAutocompleteDevice,
        val contextLevel: NativeAutocompleteContextLevel,
        val fullText: String,
        val startText: String,
        val initialRemainder: String,
        var lastText: String,
        var typedThroughChars: Int,
        val shownAtMs: Long,
        var shownReported: Boolean,
    )

    private var active: ActiveImpression? = null

    @Synchronized
    fun observe(
        text: String,
        completion: NativeInlineCompletion?,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel? = null,
        includeText: Boolean? = null,
    ) {
        val now = nowMs()
        val shouldInclude = includeText ?: getIncludeText()
        val current = active

        if (current == null) {
            if (completion != null && completion.remainder.isNotEmpty()) {
                active = createActive(text, completion, device, contextLevel, now)
            }
            return
        }

        if (completion != null && completion.remainder.isNotEmpty() && isSameSuggestion(current, completion)) {
            if (text.length > current.lastText.length &&
                current.fullText.lowercase().startsWith(text.lowercase())
            ) {
                val matched = max(0, text.length - current.startText.length)
                current.typedThroughChars = min(
                    current.initialRemainder.length,
                    max(current.typedThroughChars, matched),
                )
            }
            current.lastText = text
            current.device = device
            return
        }

        finalizeOnTransition(current, text, now, shouldInclude)
        active = if (completion != null && completion.remainder.isNotEmpty()) {
            createActive(text, completion, device, contextLevel, now)
        } else {
            null
        }
    }

    @Synchronized
    fun recordAccept(
        completion: NativeInlineCompletion,
        text: String,
        acceptedChunk: String,
        partial: Boolean,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel? = null,
        includeText: Boolean? = null,
    ) {
        val now = nowMs()
        val shouldInclude = includeText ?: getIncludeText()
        var matchActive: ActiveImpression? = null
        active?.let { current ->
            if (isSameSuggestion(current, completion)) {
                matchActive = current
            } else {
                finalizeOnTransition(current, text, now, shouldInclude)
            }
        }

        val shownAt = matchActive?.shownAtMs ?: now
        val visibleMs = max(0, (now - shownAt).toInt())
        val startText = matchActive?.startText ?: text
        val initialRemainder = matchActive?.initialRemainder ?: completion.remainder
        val isModel = completion.source == NativeAutocompleteSource.MODEL
        val effectiveContext = if (isModel) {
            contextLevel ?: completion.contextLevel ?: matchActive?.contextLevel ?: NativeAutocompleteContextLevel.BASIC
        } else {
            NativeAutocompleteContextLevel.BASIC
        }

        enqueueEvent(
            NativeAutocompleteMetricEventInput(
                ts = now,
                requestId = if (isModel) (completion.requestId ?: matchActive?.requestId) else null,
                surface = surface,
                source = completion.source,
                modelId = if (isModel) (completion.modelId ?: matchActive?.modelId) else null,
                wireMode = if (isModel) (completion.wireMode ?: matchActive?.wireMode) else null,
                device = device,
                contextLevel = effectiveContext,
                outcome = if (partial) NativeAutocompleteClientOutcome.ACCEPTED_PARTIAL else NativeAutocompleteClientOutcome.ACCEPTED_FULL,
                suggestionChars = initialRemainder.length,
                suggestionWords = countWords(initialRemainder),
                typedPrefixChars = startText.length,
                visibleMs = visibleMs,
                acceptAfterMs = visibleMs,
                acceptedChars = acceptedChunk.length,
                typedThroughChars = 0,
                latencyMs = if (isModel) (completion.latencyMs ?: matchActive?.latencyMs) else null,
                alreadyCountedShown = if (matchActive?.shownReported == true) true else null,
                typedText = if (shouldInclude) clampText(startText) else null,
                suggestionText = if (shouldInclude) clampText(initialRemainder) else null,
            ),
        )
        active = null
    }

    @Synchronized
    fun recordDismiss(
        completion: NativeInlineCompletion,
        text: String,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel? = null,
        includeText: Boolean? = null,
    ) {
        val now = nowMs()
        val shouldInclude = includeText ?: getIncludeText()
        var matchActive: ActiveImpression? = null
        active?.let { current ->
            if (isSameSuggestion(current, completion)) {
                matchActive = current
            } else {
                finalizeOnTransition(current, text, now, shouldInclude)
            }
        }

        val shownAt = matchActive?.shownAtMs ?: now
        val visibleMs = max(0, (now - shownAt).toInt())
        val startText = matchActive?.startText ?: text
        val initialRemainder = matchActive?.initialRemainder ?: completion.remainder
        val isModel = completion.source == NativeAutocompleteSource.MODEL
        val effectiveContext = if (isModel) {
            contextLevel ?: completion.contextLevel ?: matchActive?.contextLevel ?: NativeAutocompleteContextLevel.BASIC
        } else {
            NativeAutocompleteContextLevel.BASIC
        }

        enqueueEvent(
            NativeAutocompleteMetricEventInput(
                ts = now,
                requestId = if (isModel) (completion.requestId ?: matchActive?.requestId) else null,
                surface = surface,
                source = completion.source,
                modelId = if (isModel) (completion.modelId ?: matchActive?.modelId) else null,
                wireMode = if (isModel) (completion.wireMode ?: matchActive?.wireMode) else null,
                device = device,
                contextLevel = effectiveContext,
                outcome = NativeAutocompleteClientOutcome.DISMISSED,
                suggestionChars = initialRemainder.length,
                suggestionWords = countWords(initialRemainder),
                typedPrefixChars = startText.length,
                visibleMs = visibleMs,
                acceptAfterMs = null,
                acceptedChars = 0,
                typedThroughChars = 0,
                latencyMs = if (isModel) (completion.latencyMs ?: matchActive?.latencyMs) else null,
                alreadyCountedShown = if (matchActive?.shownReported == true) true else null,
                typedText = if (shouldInclude) clampText(startText) else null,
                suggestionText = if (shouldInclude) clampText(initialRemainder) else null,
            ),
        )
        active = null
    }

    @Synchronized
    fun recordSend(sentText: String, includeText: Boolean? = null) {
        val current = active ?: return
        finalizeOnTransition(current, sentText, nowMs(), includeText ?: getIncludeText())
        active = null
    }

    @Synchronized
    fun snapshotIfShown() {
        val current = active ?: return
        if (current.shownReported) return
        val now = nowMs()
        val visibleMs = max(0, (now - current.shownAtMs).toInt())
        if (visibleMs < NativeAutocompleteMetricsConstants.SHOWN_DWELL_MS) return

        current.shownReported = true
        val shouldInclude = getIncludeText()
        val isModel = current.source == NativeAutocompleteSource.MODEL
        enqueueEvent(
            NativeAutocompleteMetricEventInput(
                ts = now,
                requestId = if (isModel) current.requestId else null,
                surface = surface,
                source = current.source,
                modelId = if (isModel) current.modelId else null,
                wireMode = if (isModel) current.wireMode else null,
                device = current.device,
                contextLevel = if (isModel) current.contextLevel else NativeAutocompleteContextLevel.BASIC,
                outcome = NativeAutocompleteClientOutcome.SHOWN,
                suggestionChars = current.initialRemainder.length,
                suggestionWords = countWords(current.initialRemainder),
                typedPrefixChars = current.startText.length,
                visibleMs = visibleMs,
                acceptAfterMs = null,
                acceptedChars = 0,
                typedThroughChars = 0,
                latencyMs = if (isModel) current.latencyMs else null,
                alreadyCountedShown = null,
                typedText = if (shouldInclude) clampText(current.startText) else null,
                suggestionText = if (shouldInclude) clampText(current.initialRemainder) else null,
            ),
        )
    }

    @Synchronized
    fun clearWithoutReporting() {
        active = null
    }

    @Synchronized
    fun reset() {
        snapshotIfShown()
        active = null
    }

    private fun createActive(
        text: String,
        completion: NativeInlineCompletion,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel?,
        now: Long,
    ): ActiveImpression {
        val isModel = completion.source == NativeAutocompleteSource.MODEL
        return ActiveImpression(
            source = completion.source,
            modelId = if (isModel) completion.modelId else null,
            wireMode = if (isModel) completion.wireMode else null,
            requestId = if (isModel) completion.requestId else null,
            latencyMs = if (isModel) completion.latencyMs else null,
            device = device,
            contextLevel = if (isModel) (contextLevel ?: completion.contextLevel ?: NativeAutocompleteContextLevel.BASIC) else NativeAutocompleteContextLevel.BASIC,
            fullText = completion.fullText,
            startText = text,
            initialRemainder = completion.remainder,
            lastText = text,
            typedThroughChars = 0,
            shownAtMs = now,
            shownReported = false,
        )
    }

    private fun isSameSuggestion(active: ActiveImpression, completion: NativeInlineCompletion): Boolean {
        if (active.source != completion.source) return false
        if (active.requestId != null && completion.requestId != null && active.requestId != completion.requestId) {
            return false
        }
        return active.fullText.lowercase() == completion.fullText.lowercase()
    }

    private fun finalizeOnTransition(
        active: ActiveImpression,
        nextText: String,
        now: Long,
        includeText: Boolean,
    ) {
        val visibleMs = max(0, (now - active.shownAtMs).toInt())
        val lowerFull = active.fullText.lowercase()
        val lowerNext = nextText.lowercase()

        val fullyMatched = active.initialRemainder.isNotEmpty() &&
            nextText.length >= active.fullText.length &&
            lowerNext.startsWith(lowerFull)
        if (fullyMatched) {
            active.typedThroughChars = active.initialRemainder.length
        } else if (nextText.length > active.lastText.length && lowerFull.startsWith(lowerNext)) {
            val matched = max(0, nextText.length - active.startText.length)
            active.typedThroughChars = min(
                active.initialRemainder.length,
                max(active.typedThroughChars, matched),
            )
        }

        val isTypedThrough = fullyMatched ||
            active.typedThroughChars >= NativeAutocompleteMetricsConstants.TYPED_THROUGH_MIN_CHARS
        if (!isTypedThrough && visibleMs < NativeAutocompleteMetricsConstants.SHOWN_DWELL_MS && !active.shownReported) {
            return
        }

        val isModel = active.source == NativeAutocompleteSource.MODEL
        enqueueEvent(
            NativeAutocompleteMetricEventInput(
                ts = now,
                requestId = if (isModel) active.requestId else null,
                surface = surface,
                source = active.source,
                modelId = if (isModel) active.modelId else null,
                wireMode = if (isModel) active.wireMode else null,
                device = active.device,
                contextLevel = if (isModel) active.contextLevel else NativeAutocompleteContextLevel.BASIC,
                outcome = if (isTypedThrough) NativeAutocompleteClientOutcome.TYPED_THROUGH else NativeAutocompleteClientOutcome.DIVERGED,
                suggestionChars = active.initialRemainder.length,
                suggestionWords = countWords(active.initialRemainder),
                typedPrefixChars = active.startText.length,
                visibleMs = visibleMs,
                acceptAfterMs = null,
                acceptedChars = 0,
                typedThroughChars = if (isTypedThrough) active.typedThroughChars else 0,
                latencyMs = if (isModel) active.latencyMs else null,
                alreadyCountedShown = if (active.shownReported) true else null,
                typedText = if (includeText) clampText(active.startText) else null,
                suggestionText = if (includeText) clampText(active.initialRemainder) else null,
            ),
        )
    }

    private fun countWords(text: String): Int {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return 0
        return trimmed.split(Regex("\\s+")).size
    }

    private fun clampText(text: String): String =
        if (text.length <= NativeAutocompleteMetricsConstants.MAX_CLIENT_TEXT_CHARS) {
            text
        } else {
            text.substring(0, NativeAutocompleteMetricsConstants.MAX_CLIENT_TEXT_CHARS)
        }
}

class NativeAutocompleteMetricsCollector(
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val flushIntervalMs: Long = NativeAutocompleteMetricsConstants.FLUSH_INTERVAL_MS,
    private val maxQueueSize: Int = NativeAutocompleteMetricsConstants.MAX_QUEUE_SIZE,
    private val maxBatchEvents: Int = NativeAutocompleteMetricsConstants.MAX_BATCH_EVENTS,
    private val maxBatchBytes: Int = NativeAutocompleteMetricsConstants.MAX_SERIALIZED_BATCH_BYTES,
    private val isLockedProvider: () -> Boolean = { false },
    send: suspend (List<NativeAutocompleteMetricEventInput>) -> Unit,
) {
    private val lock = Any()
    private val queue = ArrayDeque<NativeAutocompleteMetricEventInput>()

    @Volatile
    private var sender: suspend (List<NativeAutocompleteMetricEventInput>) -> Unit = send

    @Volatile
    private var disposed = false
    private var periodicJob: Job? = null

    val pendingCount: Int
        get() = synchronized(lock) { queue.size }

    fun updateSender(send: suspend (List<NativeAutocompleteMetricEventInput>) -> Unit) {
        sender = send
    }

    fun enqueue(event: NativeAutocompleteMetricEventInput) {
        synchronized(lock) {
            if (disposed || isLockedProvider()) return
            queue.addLast(event)
            while (queue.size > maxQueueSize) {
                queue.removeFirst()
            }
            ensurePeriodicTimerLocked()
        }
    }

    suspend fun flush(drainAll: Boolean = false): Boolean {
        if (disposed || isLockedProvider() ||
            !AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLockedProvider())
        ) {
            return false
        }
        var sentAny = false
        do {
            val batch = synchronized(lock) { takeBoundedBatchLocked() }
            if (batch.isEmpty()) break
            sentAny = true
            try {
                sender(batch)
            } catch (_: Exception) {
                // Fire-and-forget: drop failed batch so typing/UX is never delayed.
                return false
            }
            if (disposed || isLockedProvider()) return sentAny
            val hasMore = synchronized(lock) { queue.isNotEmpty() }
        } while (drainAll && hasMore)
        return sentAny
    }

    fun clear() {
        synchronized(lock) {
            queue.clear()
            periodicJob?.cancel()
            periodicJob = null
        }
    }

    fun dispose() {
        disposed = true
        clear()
    }

    private fun ensurePeriodicTimerLocked() {
        if (periodicJob?.isActive == true || disposed || flushIntervalMs <= 0L) return
        periodicJob = scope.launch {
            while (isActive && !disposed) {
                delay(flushIntervalMs)
                val isEmpty = synchronized(lock) { queue.isEmpty() }
                if (isEmpty) {
                    synchronized(lock) { periodicJob = null }
                    break
                }
                flush()
            }
        }
    }

    private fun takeBoundedBatchLocked(): List<NativeAutocompleteMetricEventInput> {
        val batch = mutableListOf<NativeAutocompleteMetricEventInput>()
        var bytes = 16
        val capEvents = min(maxBatchEvents, NativeAutocompleteMetricsConstants.MAX_BATCH_EVENTS)

        while (queue.isNotEmpty() && batch.size < capEvents) {
            val next = queue.first()
            val itemBytes = next.toJsonObject().toString().toByteArray(Charsets.UTF_8).size +
                (if (batch.isEmpty()) 0 else 1)
            if (bytes + itemBytes > maxBatchBytes) {
                if (batch.isNotEmpty()) break
                val stripped = queue.removeFirst().strippingOptionalText()
                val strippedBytes = stripped.toJsonObject().toString().toByteArray(Charsets.UTF_8).size
                if (strippedBytes + 16 <= maxBatchBytes) {
                    batch.add(stripped)
                }
                break
            }
            queue.removeFirst()
            batch.add(next)
            bytes += itemBytes
        }
        return batch
    }
}
