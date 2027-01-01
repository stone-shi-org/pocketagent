package com.shifamily.pocketagent.core

/**
 * Visual surface kind signaled from the web app via `setThemeSurface` so the native
 * Android shell syncs `WindowInsetsControllerCompat` light/dark system bar icons,
 * WebView/container backgrounds, and edge-to-edge chrome (PA-373, mirroring iOS PA-346).
 */
enum class NativeThemeSurfaceKind(val wireValue: String) {
    LIGHT("light"),
    DARK("dark"),
    TERMINAL("terminal");

    companion object {
        fun fromWire(value: String): NativeThemeSurfaceKind? = entries.firstOrNull { it.wireValue == value }
    }
}

/** Exact 8-bit RGB channels parsed from a validated `#RRGGBB` color literal. */
data class ThemeSurfaceRgb(
    val red: Int,
    val green: Int,
    val blue: Int,
) {
    init {
        require(red in 0..255) { "red out of range: $red" }
        require(green in 0..255) { "green out of range: $green" }
        require(blue in 0..255) { "blue out of range: $blue" }
    }

    /** Opaque 32-bit `0xAARRGGBB` integer suitable for Android `Color` / `View.setBackgroundColor`. */
    val argbInt: Int
        get() = (0xFF shl 24) or (red shl 16) or (green shl 8) or blue

    companion object {
        val WHITE = ThemeSurfaceRgb(red = 0xFF, green = 0xFF, blue = 0xFF)
        val DARK_SHELL = ThemeSurfaceRgb(red = 0x11, green = 0x13, blue = 0x18)
        val TERMINAL_DARK = ThemeSurfaceRgb(red = 0x0B, green = 0x0E, blue = 0x13)
    }
}

/** Validated `setThemeSurface` bridge payload. */
data class ThemeSurfacePayload(
    val surface: NativeThemeSurfaceKind,
    /** Canonical lowercase `#rrggbb`. */
    val backgroundHex: String,
    val rgb: ThemeSurfaceRgb = ThemeSurfaceValidator.parseHex(backgroundHex)?.second
        ?: ThemeSurfaceRgb.WHITE,
) {
    /** Dark and terminal surfaces need light (white) status and navigation bar icons. */
    val prefersLightStatusBarContent: Boolean
        get() = surface == NativeThemeSurfaceKind.DARK || surface == NativeThemeSurfaceKind.TERMINAL

    /**
     * Direct boolean for `WindowInsetsControllerCompat.isAppearanceLightStatusBars` and
     * `isAppearanceLightNavigationBars` (`true` = dark icons on light background,
     * `false` = light/white icons on dark background).
     */
    val prefersDarkSystemBarIcons: Boolean
        get() = !prefersLightStatusBarContent

    companion object {
        val DEFAULT_LIGHT = ThemeSurfacePayload(
            surface = NativeThemeSurfaceKind.LIGHT,
            backgroundHex = "#ffffff",
            rgb = ThemeSurfaceRgb.WHITE,
        )

        val DEFAULT_DARK = ThemeSurfacePayload(
            surface = NativeThemeSurfaceKind.DARK,
            backgroundHex = "#111318",
            rgb = ThemeSurfaceRgb.DARK_SHELL,
        )

        val DEFAULT_TERMINAL = ThemeSurfacePayload(
            surface = NativeThemeSurfaceKind.TERMINAL,
            backgroundHex = "#0b0e13",
            rgb = ThemeSurfaceRgb.TERMINAL_DARK,
        )
    }
}

/** Strict key allowlist and ASCII `#RRGGBB` validator for `setThemeSurface` bridge messages. */
object ThemeSurfaceValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf("type", "surface", "backgroundHex")

    /**
     * Parses a strict 7-character ASCII `#RRGGBB` hex string (no shorthand `#fff`,
     * no alpha `#rrggbbaa`, no surrounding whitespace, no `rgb(...)`).
     */
    fun parseHex(raw: String): Pair<String, ThemeSurfaceRgb>? {
        if (raw.length != 7 || raw[0] != '#') return null
        val rHi = hexNibble(raw[1]) ?: return null
        val rLo = hexNibble(raw[2]) ?: return null
        val gHi = hexNibble(raw[3]) ?: return null
        val gLo = hexNibble(raw[4]) ?: return null
        val bHi = hexNibble(raw[5]) ?: return null
        val bLo = hexNibble(raw[6]) ?: return null
        val rgb = ThemeSurfaceRgb(
            red = (rHi shl 4) or rLo,
            green = (gHi shl 4) or gLo,
            blue = (bHi shl 4) or bLo,
        )
        return raw.lowercase() to rgb
    }

    @Throws(BridgeMessageError::class)
    fun validate(surfaceRaw: String, backgroundHexRaw: String): ThemeSurfacePayload {
        val surface = NativeThemeSurfaceKind.fromWire(surfaceRaw)
            ?: throw BridgeMessageError.InvalidField("surface")
        val (canonicalHex, rgb) = parseHex(backgroundHexRaw)
            ?: throw BridgeMessageError.InvalidField("backgroundHex")
        return ThemeSurfacePayload(
            surface = surface,
            backgroundHex = canonicalHex,
            rgb = rgb,
        )
    }

    private fun hexNibble(ch: Char): Int? = when (ch) {
        in '0'..'9' -> ch.code - '0'.code
        in 'a'..'f' -> ch.code - 'a'.code + 10
        in 'A'..'F' -> ch.code - 'A'.code + 10
        else -> null
    }
}

/**
 * Pure policy resolving the active edge-to-edge surface and launch skeleton visibility so
 * App Lock, onboarding, and offline error banners always render on PocketAgent's light
 * surface and never leak stale content (PA-373).
 */
object ShellSurfacePolicy {
    fun effectiveThemeSurface(
        hasActiveProfile: Boolean,
        isLocked: Boolean,
        hasLoadError: Boolean,
        requested: ThemeSurfacePayload,
    ): ThemeSurfacePayload = if (hasActiveProfile && !isLocked && !hasLoadError) {
        requested
    } else {
        ThemeSurfacePayload.DEFAULT_LIGHT
    }

    fun shouldShowLaunchSkeleton(
        hasActiveProfile: Boolean,
        isLocked: Boolean,
        hasLoadError: Boolean,
        hasFinishedInitialPaint: Boolean,
    ): Boolean = hasActiveProfile && !isLocked && !hasLoadError && !hasFinishedInitialPaint
}
