package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class AppBuildVersionFormatterTest {

    @Test
    fun formatsDisplayVersionWithShortVersionSevenCharShaAndUtcBuildTime() {
        assertEquals(
            "0.1.0 (c658852 · 2027-01-01 15:44 UTC)",
            AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = "0.1.0",
                gitSha = "c658852",
                buildTime = "2027-01-01 15:44 UTC",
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
            "1.2.3 (c658852 · 2027-01-01 15:44 UTC)",
            AppBuildVersionFormatter.formatDisplayVersion(
                shortVersion = "1.2.3",
                gitSha = "C6588525A1B2C3D4E5F60718293A4B5C6D7E8F90",
                buildTime = "2027-01-01 15:44 UTC",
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
            AppBuildVersionFormatter.formatDisplayVersion(null, null, null),
        )
    }

    @Test
    fun rejectsSensitivePatternsInBuildTime() {
        assertNull(AppBuildVersionFormatter.normalizeBuildTime("Bearer supersecret123456"))
        assertEquals(
            "0.1.0 (dev)",
            AppBuildVersionFormatter.formatDisplayVersion("0.1.0", "dev", "Bearer supersecret123456"),
        )
    }
}
