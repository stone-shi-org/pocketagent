package com.shifamily.pocketagent.core

/**
 * Pure-JVM symbolic Android `HapticFeedbackConstants` targets mapped in `:app`
 * (`HapticsManager.kt`) without pulling Android framework types into `:core`.
 */
enum class AndroidHapticViewConstant {
    CLOCK_TICK,
    CONTEXT_CLICK,
    VIRTUAL_KEY,
    LONG_PRESS,
    CONFIRM,
    REJECT,
}

/**
 * Pure-JVM symbolic Android `VibrationEffect` targets used for rich tactile
 * differentiation (`MEDIUM`, `HEAVY`, `WARNING`) or viewless fallbacks.
 */
enum class AndroidVibrationPattern {
    PREDEFINED_TICK,
    PREDEFINED_CLICK,
    PREDEFINED_HEAVY_CLICK,
    PREDEFINED_DOUBLE_CLICK,
    WARNING_WAVEFORM,
    ERROR_WAVEFORM,
}

/**
 * Declarative Android haptic dispatch plan for one of the 7 closed-enum
 * [NativeHapticStyle] values.
 *
 * When [preferVibrationEffect] is `true`, `:app`'s `HapticsManager` uses
 * `VibratorManager` + `VibrationEffect` (respecting system touch-haptics
 * settings) and falls back cleanly to [viewConstant] when a vibrator is absent.
 * Otherwise, `:app` prefers `View.performHapticFeedback(viewConstant)` directly
 * and falls back to [vibrationPattern] when no `View` is attached.
 */
data class AndroidHapticSpec(
    val style: NativeHapticStyle,
    val viewConstant: AndroidHapticViewConstant,
    val vibrationPattern: AndroidVibrationPattern,
    val preferVibrationEffect: Boolean,
)

/**
 * Pure-JVM haptics policy (PA-374) mapping the closed 7-style enum to idiomatic
 * Android `HapticFeedbackConstants` (`CLOCK_TICK`, `CONFIRM`, `REJECT`,
 * `CONTEXT_CLICK`, `LONG_PRESS`) and `VibrationEffect` specs while strictly
 * enforcing [AppLockPolicy].
 */
object HapticsPolicy {
    val ALL_STYLES: List<NativeHapticStyle> = NativeHapticStyle.entries

    /**
     * Resolves the Android haptic dispatch plan for [style], returning `null`
     * whenever App Lock is active (`AppLockPolicy.allows` is `false`).
     */
    fun resolve(style: NativeHapticStyle, isLocked: Boolean): AndroidHapticSpec? {
        if (!AppLockPolicy.allows(BridgeMessage.Haptic(style), isLocked = isLocked)) {
            return null
        }
        return specFor(style)
    }

    /** Exhaustive mapping over the 7 closed-enum haptic styles. */
    fun specFor(style: NativeHapticStyle): AndroidHapticSpec = when (style) {
        NativeHapticStyle.LIGHT -> AndroidHapticSpec(
            style = NativeHapticStyle.LIGHT,
            viewConstant = AndroidHapticViewConstant.CONTEXT_CLICK,
            vibrationPattern = AndroidVibrationPattern.PREDEFINED_TICK,
            preferVibrationEffect = false,
        )

        NativeHapticStyle.MEDIUM -> AndroidHapticSpec(
            style = NativeHapticStyle.MEDIUM,
            viewConstant = AndroidHapticViewConstant.CONTEXT_CLICK,
            vibrationPattern = AndroidVibrationPattern.PREDEFINED_CLICK,
            preferVibrationEffect = true,
        )

        NativeHapticStyle.HEAVY -> AndroidHapticSpec(
            style = NativeHapticStyle.HEAVY,
            viewConstant = AndroidHapticViewConstant.LONG_PRESS,
            vibrationPattern = AndroidVibrationPattern.PREDEFINED_HEAVY_CLICK,
            preferVibrationEffect = true,
        )

        NativeHapticStyle.SELECTION -> AndroidHapticSpec(
            style = NativeHapticStyle.SELECTION,
            viewConstant = AndroidHapticViewConstant.CLOCK_TICK,
            vibrationPattern = AndroidVibrationPattern.PREDEFINED_TICK,
            preferVibrationEffect = false,
        )

        NativeHapticStyle.SUCCESS -> AndroidHapticSpec(
            style = NativeHapticStyle.SUCCESS,
            viewConstant = AndroidHapticViewConstant.CONFIRM,
            vibrationPattern = AndroidVibrationPattern.PREDEFINED_DOUBLE_CLICK,
            preferVibrationEffect = false,
        )

        NativeHapticStyle.WARNING -> AndroidHapticSpec(
            style = NativeHapticStyle.WARNING,
            viewConstant = AndroidHapticViewConstant.REJECT,
            vibrationPattern = AndroidVibrationPattern.WARNING_WAVEFORM,
            preferVibrationEffect = true,
        )

        NativeHapticStyle.ERROR -> AndroidHapticSpec(
            style = NativeHapticStyle.ERROR,
            viewConstant = AndroidHapticViewConstant.REJECT,
            vibrationPattern = AndroidVibrationPattern.ERROR_WAVEFORM,
            preferVibrationEffect = false,
        )
    }
}
