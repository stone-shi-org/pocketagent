package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ThemeSurfaceTest {
    private val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
    private val allowedFrame = BridgeFrameContext(
        sourceOrigin = "https://hub.example.com",
        isMainFrame = true,
        frameUrl = "https://hub.example.com/#/s/sess-1",
    )

    @Test
    fun parsesStrictSixDigitHexAndComputesRgbAndSystemBarIconPolarity() {
        val parsedLight = ThemeSurfaceValidator.validate("light", "#FFFFFF")
        assertEquals(ThemeSurfacePayload.DEFAULT_LIGHT, parsedLight)
        assertEquals(ThemeSurfaceRgb(0xFF, 0xFF, 0xFF), parsedLight.rgb)
        assertEquals(0xFFFFFFFF.toInt(), parsedLight.rgb.argbInt)
        assertFalse(parsedLight.prefersLightStatusBarContent)
        assertTrue(parsedLight.prefersDarkSystemBarIcons)

        val parsedTerminal = ThemeSurfaceValidator.validate("terminal", "#0B0E13")
        assertEquals(ThemeSurfacePayload.DEFAULT_TERMINAL, parsedTerminal)
        assertEquals("#0b0e13", parsedTerminal.backgroundHex)
        assertEquals(ThemeSurfaceRgb(0x0B, 0x0E, 0x13), parsedTerminal.rgb)
        assertEquals(0xFF0B0E13.toInt(), parsedTerminal.rgb.argbInt)
        assertTrue(parsedTerminal.prefersLightStatusBarContent)
        assertFalse(parsedTerminal.prefersDarkSystemBarIcons)

        val parsedDark = ThemeSurfaceValidator.validate("dark", "#12161F")
        assertEquals("#12161f", parsedDark.backgroundHex)
        assertEquals(ThemeSurfaceRgb(0x12, 0x16, 0x1F), parsedDark.rgb)
        assertTrue(parsedDark.prefersLightStatusBarContent)
        assertFalse(parsedDark.prefersDarkSystemBarIcons)
    }

    @Test
    fun parseHexRejectsShorthandAlphaWhitespaceAndNonHexFormats() {
        assertNull(ThemeSurfaceValidator.parseHex("#fff"))
        assertNull(ThemeSurfaceValidator.parseHex("#0b0e13ff"))
        assertNull(ThemeSurfaceValidator.parseHex("0b0e13"))
        assertNull(ThemeSurfaceValidator.parseHex(" #0b0e13"))
        assertNull(ThemeSurfaceValidator.parseHex("#0b0e13 "))
        assertNull(ThemeSurfaceValidator.parseHex("rgb(11,14,19)"))
        assertNull(ThemeSurfaceValidator.parseHex("#0b0e1g"))
        assertNull(ThemeSurfaceValidator.parseHex(""))
    }

    @Test
    fun bridgeDecoderEnforcesStrictKeyAllowlistSurfaceEnumAndHexForSetThemeSurface() {
        // Valid terminal & light payloads
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.SetThemeSurface(ThemeSurfacePayload.DEFAULT_TERMINAL)),
            BridgeMessageDecoder.decode(
                """{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#0B0E13"}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Success(BridgeMessage.SetThemeSurface(ThemeSurfacePayload.DEFAULT_LIGHT)),
            BridgeMessageDecoder.decode(
                """{"type":"setThemeSurface","surface":"light","backgroundHex":"#FFFFFF"}""",
                allowedFrame,
                guard,
            ),
        )

        // Rejects unknown top-level keys (strict allowlist)
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.DisallowedField("statusBarStyle")),
            BridgeMessageDecoder.decode(
                """{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#0b0e13","statusBarStyle":"light"}""",
                allowedFrame,
                guard,
            ),
        )

        // Rejects invalid surface enum values
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("surface")),
            BridgeMessageDecoder.decode(
                """{"type":"setThemeSurface","surface":"oled","backgroundHex":"#000000"}""",
                allowedFrame,
                guard,
            ),
        )

        // Rejects malformed backgroundHex values (3-char, 8-char alpha, CSS rgb, missing #)
        for (badHex in listOf("#fff", "#0b0e13ff", "0b0e13", "rgb(0,0,0)", "#0b0e1z", " #ffffff")) {
            assertEquals(
                "Expected InvalidField(backgroundHex) for $badHex",
                BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("backgroundHex")),
                BridgeMessageDecoder.decode(
                    """{"type":"setThemeSurface","surface":"terminal","backgroundHex":"$badHex"}""",
                    allowedFrame,
                    guard,
                ),
            )
        }

        // Rejects missing required fields or wrong JSON types
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("backgroundHex")),
            BridgeMessageDecoder.decode(
                """{"type":"setThemeSurface","surface":"terminal"}""",
                allowedFrame,
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.InvalidField("surface")),
            BridgeMessageDecoder.decode(
                """{"type":"setThemeSurface","surface":123,"backgroundHex":"#0b0e13"}""",
                allowedFrame,
                guard,
            ),
        )

        // Rejects cross-origin and subframe invocations
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.SubframeRejected),
            BridgeMessageDecoder.decode(
                """{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#0b0e13"}""",
                allowedFrame.copy(isMainFrame = false),
                guard,
            ),
        )
        assertEquals(
            BridgeDecodeResult.Failure(BridgeMessageError.UnauthorizedOrigin),
            BridgeMessageDecoder.decode(
                """{"type":"setThemeSurface","surface":"terminal","backgroundHex":"#0b0e13"}""",
                BridgeFrameContext("https://evil.example.com", isMainFrame = true),
                guard,
            ),
        )
    }

    @Test
    fun shellSurfacePolicyForcesLightSurfaceAndHidesSkeletonUnderLockOrError() {
        val terminal = ThemeSurfacePayload.DEFAULT_TERMINAL

        assertEquals(
            terminal,
            ShellSurfacePolicy.effectiveThemeSurface(
                hasActiveProfile = true,
                isLocked = false,
                hasLoadError = false,
                requested = terminal,
            ),
        )
        assertEquals(
            ThemeSurfacePayload.DEFAULT_LIGHT,
            ShellSurfacePolicy.effectiveThemeSurface(
                hasActiveProfile = true,
                isLocked = true,
                hasLoadError = false,
                requested = terminal,
            ),
        )
        assertEquals(
            ThemeSurfacePayload.DEFAULT_LIGHT,
            ShellSurfacePolicy.effectiveThemeSurface(
                hasActiveProfile = true,
                isLocked = false,
                hasLoadError = true,
                requested = terminal,
            ),
        )
        assertEquals(
            ThemeSurfacePayload.DEFAULT_LIGHT,
            ShellSurfacePolicy.effectiveThemeSurface(
                hasActiveProfile = false,
                isLocked = false,
                hasLoadError = false,
                requested = terminal,
            ),
        )

        // Launch skeleton only shows while initial paint is pending AND unlocked AND no error banner.
        assertTrue(
            ShellSurfacePolicy.shouldShowLaunchSkeleton(
                hasActiveProfile = true,
                isLocked = false,
                hasLoadError = false,
                hasFinishedInitialPaint = false,
            ),
        )
        assertFalse(
            ShellSurfacePolicy.shouldShowLaunchSkeleton(
                hasActiveProfile = true,
                isLocked = true,
                hasLoadError = false,
                hasFinishedInitialPaint = false,
            ),
        )
        assertFalse(
            ShellSurfacePolicy.shouldShowLaunchSkeleton(
                hasActiveProfile = true,
                isLocked = false,
                hasLoadError = true,
                hasFinishedInitialPaint = false,
            ),
        )
        assertFalse(
            ShellSurfacePolicy.shouldShowLaunchSkeleton(
                hasActiveProfile = true,
                isLocked = false,
                hasLoadError = false,
                hasFinishedInitialPaint = true,
            ),
        )
        assertFalse(
            ShellSurfacePolicy.shouldShowLaunchSkeleton(
                hasActiveProfile = false,
                isLocked = false,
                hasLoadError = false,
                hasFinishedInitialPaint = false,
            ),
        )
    }
}
