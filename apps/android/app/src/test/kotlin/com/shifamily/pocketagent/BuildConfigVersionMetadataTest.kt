package com.shifamily.pocketagent

import com.shifamily.pocketagent.core.AppBuildVersionFormatter
import com.shifamily.pocketagent.core.DiagnosticsSanitizer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId

class BuildConfigVersionMetadataTest {

    @Test
    fun buildConfigEmbedsValidGitShaBuildTimeAndFormatsInDeviceTimeZone() {
        assertTrue("versionCode must remain a positive integer", BuildConfig.VERSION_CODE >= 1)
        assertTrue(
            "versionName must remain SemVer-safe (got: ${BuildConfig.VERSION_NAME})",
            Regex("^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?$").matches(BuildConfig.VERSION_NAME),
        )
        assertTrue(
            "GIT_SHA must be a 7-char lowercase hex rev or 'dev' (got: ${BuildConfig.GIT_SHA})",
            BuildConfig.GIT_SHA == "dev" || Regex("^[0-9a-f]{7}$").matches(BuildConfig.GIT_SHA),
        )
        assertTrue(
            "BUILD_TIME must match 'YYYY-MM-DD HH:mm UTC' (got: ${BuildConfig.BUILD_TIME})",
            Regex("^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2} UTC$").matches(BuildConfig.BUILD_TIME),
        )
        val expectedUtcDisplay = "${BuildConfig.VERSION_NAME} (${BuildConfig.GIT_SHA} · ${BuildConfig.BUILD_TIME})"
        assertEquals(expectedUtcDisplay, BuildConfig.DISPLAY_VERSION)

        for (zoneId in listOf(
            ZoneId.systemDefault(),
            ZoneId.of("UTC"),
            ZoneId.of("America/Los_Angeles"),
            ZoneId.of("Asia/Tokyo"),
            ZoneId.of("Asia/Kolkata"),
        )) {
            val formatted = AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = BuildConfig.VERSION_NAME,
                gitSha = BuildConfig.GIT_SHA,
                buildTime = BuildConfig.BUILD_TIME,
                zoneId = zoneId,
            )
            assertEquals(
                "DiagnosticsSanitizer must preserve localized build version '$formatted' for $zoneId",
                formatted,
                DiagnosticsSanitizer.sanitizeVersion(formatted),
            )
            assertFalse(DiagnosticsSanitizer.containsSensitivePattern(formatted))
        }
    }
}
