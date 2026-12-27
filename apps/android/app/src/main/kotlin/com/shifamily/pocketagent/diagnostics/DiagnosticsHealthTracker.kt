package com.shifamily.pocketagent.diagnostics

import com.shifamily.pocketagent.core.DiagnosticsHealthStatus
import com.shifamily.pocketagent.core.HealthProbeFailure
import com.shifamily.pocketagent.core.HealthProbeSuccess
import com.shifamily.pocketagent.core.ServerKind
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/**
 * Strictly in-memory record of the latest `GET /health` probe result per saved server
 * profile so [DiagnosticsScreen] displays latency immediately and updates live without
 * persisting telemetry to disk (PA-386, mirrors iOS PA-359 `DiagnosticsHealthRecord`).
 */
data class DiagnosticsHealthRecord(
    val latencyMs: Int?,
    val checkedAtEpochMs: Long,
    val status: DiagnosticsHealthStatus,
    val serverVersion: String?,
    val serverKind: ServerKind,
)

class DiagnosticsHealthTracker {
    private val _recordsByProfileId = MutableStateFlow<Map<String, DiagnosticsHealthRecord>>(emptyMap())
    val recordsByProfileId: StateFlow<Map<String, DiagnosticsHealthRecord>> = _recordsByProfileId.asStateFlow()

    fun recordFor(profileId: String?): DiagnosticsHealthRecord? =
        profileId?.let { _recordsByProfileId.value[it] }

    fun recordSuccess(
        success: HealthProbeSuccess,
        profileId: String,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) {
        _recordsByProfileId.update { current ->
            current + (
                profileId to DiagnosticsHealthRecord(
                    latencyMs = success.latencyMs,
                    checkedAtEpochMs = nowEpochMs,
                    status = DiagnosticsHealthStatus.Healthy,
                    serverVersion = success.version,
                    serverKind = success.kind,
                )
            )
        }
    }

    fun recordFailure(
        failure: HealthProbeFailure,
        profileId: String,
        fallbackKind: ServerKind,
        fallbackVersion: String?,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) {
        _recordsByProfileId.update { current ->
            current + (
                profileId to DiagnosticsHealthRecord(
                    latencyMs = null,
                    checkedAtEpochMs = nowEpochMs,
                    status = DiagnosticsHealthStatus.fromFailure(failure),
                    serverVersion = fallbackVersion,
                    serverKind = fallbackKind,
                )
            )
        }
    }

    fun remove(profileId: String) {
        _recordsByProfileId.update { current -> current - profileId }
    }

    fun clearAll() {
        _recordsByProfileId.value = emptyMap()
    }
}
