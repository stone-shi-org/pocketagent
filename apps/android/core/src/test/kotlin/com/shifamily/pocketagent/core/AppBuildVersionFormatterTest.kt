package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneId
import java.time.ZoneOffset

class AppBuildVersionFormatterTest {

    private val utc = ZoneId.of("UTC")
    private val pacific = ZoneId.of("America/Los_Angeles")
    private val tokyo = ZoneId.of("Asia/Tokyo")
    private val india = ZoneId.of("Asia/Kolkata")

    @Test
    fun formatsDisplayVersionWithShortVersionSevenCharShaAndDeviceTimeZone() {
        // UTC stays UTC
        assertEquals(
            "0.1.0 (c658852 · 2027-01-01 15:44 UTC)",
            AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = "0.1.0",
                gitSha = "c658852",
                buildTime = "2027-01-01 15:44 UTC",
                zoneId = utc,
            ),
        )

        // America/Los_Angeles in winter (UTC-8 -> PST)
        assertEquals(
            "0.1.0 (c658852 · 2027-01-01 07:44 PST)",
            AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = "0.1.0",
                gitSha = "c658852",
                buildTime = "2027-01-01 15:44 UTC",
                zoneId = pacific,
            ),
        )

        // Date rollover forward in Asia/Tokyo (UTC+9 -> 2027-01-02 00:44)
        val tokyoDisplay = AppBuildVersionFormatter.formatDisplayVersion(
            shortVersion = "0.1.0",
            gitSha = "c658852",
            buildTime = "2027-01-01 15:44 UTC",
            zoneId = tokyo,
        )
        assertTrue("Unexpected Tokyo display: $tokyoDisplay", tokyoDisplay.startsWith("0.1.0 (c658852 · 2027-01-02 00:44 "))
        assertEquals(tokyoDisplay, DiagnosticsSanitizer.sanitizeVersion(tokyoDisplay))

        // Half-hour offset in Asia/Kolkata (UTC+5:30 -> 2027-01-01 21:14)
        val indiaDisplay = AppBuildVersionFormatter.formatDisplayVersion(
            shortVersion = "0.1.0",
            gitSha = "c658852",
            buildTime = "2027-01-01 15:44 UTC",
            zoneId = india,
        )
        assertTrue("Unexpected India display: $indiaDisplay", indiaDisplay.startsWith("0.1.0 (c658852 · 2027-01-01 21:14 "))
        assertEquals(indiaDisplay, DiagnosticsSanitizer.sanitizeVersion(indiaDisplay))

        // Fixed offset ZoneOffset
        val fixedDisplay = AppBuildVersionFormatter.formatDisplayVersion(
            shortVersion = "0.1.0",
            gitSha = "c658852",
            buildTime = "2027-01-01 15:44 UTC",
            zoneId = ZoneOffset.ofHoursMinutes(5, 30),
        )
        assertNotNull(DiagnosticsSanitizer.sanitizeVersion(fixedDisplay))
        assertTrue("Unexpected fixed-offset display: $fixedDisplay", fixedDisplay.startsWith("0.1.0 (c658852 · 2027-01-01 21:14 "))
    }

    @Test
    fun convertsDstAndIso8601TimestampsIntoDeviceTimeZone() {
        assertEquals(
            "0.1.0 (c658852 · 2027-07-01 08:44 PDT)",
            AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = "0.1.0",
                gitSha = "c658852",
                buildTime = "2027-07-01T15:44:00Z",
                zoneId = pacific,
            ),
        )
    }

    @Test
    fun normalizesFullHexShaToSevenLowercaseCharacters() {
        assertEquals(
            "c658852",
            AppBuildVersionFormatter.normalizeGitSha("C6588525A1B2C3D4E5F60718293A4B5C6D7E8F90"),
        )
        assertEquals(
            "1.2.3 (c658852 · 2027-01-01 07:44 PST)",
            AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = "1.2.3",
                gitSha = "C6588525A1B2C3D4E5F60718293A4B5C6D7E8F90",
                buildTime = "2027-01-01 15:44 UTC",
                zoneId = pacific,
            ),
        )
    }

    @Test
    fun fallsBackGracefullyWhenMetadataMissingOrUnexpanded() {
        assertEquals("0.1.0", AppBuildVersionFormatter.normalizeShortVersion(null))
        assertEquals("0.1.0", AppBuildVersionFormatter.normalizeShortVersion("\$(MARKETING_VERSION)"))
        assertEquals("dev", AppBuildVersionFormatter.normalizeGitSha(null))
        assertEquals("dev", AppBuildVersionFormatter.normalizeGitSha(""))
        assertEquals("dev", AppBuildVersionFormatter.normalizeGitSha("\$(POCKETAGENT_GIT_SHA)"))
        assertNull(AppBuildVersionFormatter.normalizeBuildTime(null))
        assertNull(AppBuildVersionFormatter.normalizeBuildTime(""))
        assertNull(AppBuildVersionFormatter.normalizeBuildTime("\$(POCKETAGENT_BUILD_TIME)"))
        assertEquals(
            "0.1.0 (dev)",
            AppBuildVersionFormatter.formatDisplayVersion(null, null, null, zoneId = pacific),
        )
    }

    @Test
    fun rejectsSensitivePatternsInBuildTime() {
        assertNull(AppBuildVersionFormatter.normalizeBuildTime("Bearer supersecret123456"))
        assertEquals(
            "0.1.0 (dev)",
            AppBuildVersionFormatter.formatDisplayVersion("0.1.0", "dev", "Bearer supersecret123456", zoneId = pacific),
        )
    }
}
