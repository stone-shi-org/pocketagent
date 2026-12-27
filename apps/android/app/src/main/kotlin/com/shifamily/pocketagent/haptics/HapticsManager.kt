package com.shifamily.pocketagent.haptics

import android.content.Context
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.View
import com.shifamily.pocketagent.core.AndroidHapticSpec
import com.shifamily.pocketagent.core.AndroidHapticViewConstant
import com.shifamily.pocketagent.core.AndroidVibrationPattern
import com.shifamily.pocketagent.core.HapticsPolicy
import com.shifamily.pocketagent.core.NativeHapticStyle

/**
 * Android tactile haptics wrapper (PA-374) mirroring iOS `HapticsManager`.
 *
 * Maps the closed 7-style [NativeHapticStyle] enum (`light`, `medium`, `heavy`,
 * `selection`, `success`, `warning`, `error`) onto idiomatic Android
 * [HapticFeedbackConstants] (`CLOCK_TICK`, `CONFIRM`, `REJECT`, `CONTEXT_CLICK`,
 * `LONG_PRESS`) and API 31+ [VibrationEffect] patterns via [VibratorManager].
 *
 * Always enforces [HapticsPolicy] / `AppLockPolicy` so zero pulses fire while
 * App Lock is active, and honors the user's system touch-feedback setting.
 */
class HapticsManager(context: Context) {
    private val appContext = context.applicationContext
    private val vibrator: Vibrator? by lazy {
        try {
            appContext.getSystemService(VibratorManager::class.java)?.defaultVibrator
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Triggers a single tactile pulse for [style], unless App Lock is active or
     * system touch feedback is disabled.
     */
    fun trigger(style: NativeHapticStyle, isLocked: Boolean, view: View? = null): Boolean {
        val spec = HapticsPolicy.resolve(style, isLocked = isLocked) ?: return false
        return dispatchSpec(spec, view)
    }

    private fun dispatchSpec(spec: AndroidHapticSpec, view: View?): Boolean {
        if (spec.preferVibrationEffect) {
            if (performVibrationEffect(spec.vibrationPattern)) return true
            if (performViewFeedback(view, spec.viewConstant)) return true
            return false
        }
        if (performViewFeedback(view, spec.viewConstant)) return true
        return performVibrationEffect(spec.vibrationPattern)
    }

    private fun performViewFeedback(view: View?, constant: AndroidHapticViewConstant): Boolean {
        if (view == null || !view.isAttachedToWindow) return false
        return try {
            view.performHapticFeedback(constant.toPlatformConstant())
        } catch (_: Exception) {
            false
        }
    }

    private fun performVibrationEffect(pattern: AndroidVibrationPattern): Boolean {
        val v = vibrator ?: return false
        if (!v.hasVibrator()) return false
        if (!isSystemTouchFeedbackEnabled()) return false
        return try {
            val effect = buildVibrationEffect(pattern, v)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val attrs = VibrationAttributes.createForUsage(VibrationAttributes.USAGE_TOUCH)
                v.vibrate(effect, attrs)
            } else {
                @Suppress("DEPRECATION")
                v.vibrate(effect)
            }
            true
        } catch (_: SecurityException) {
            false
        } catch (_: Exception) {
            false
        }
    }

    private fun buildVibrationEffect(pattern: AndroidVibrationPattern, vibrator: Vibrator): VibrationEffect =
        when (pattern) {
            AndroidVibrationPattern.PREDEFINED_TICK ->
                VibrationEffect.createPredefined(VibrationEffect.EFFECT_TICK)

            AndroidVibrationPattern.PREDEFINED_CLICK ->
                VibrationEffect.createPredefined(VibrationEffect.EFFECT_CLICK)

            AndroidVibrationPattern.PREDEFINED_HEAVY_CLICK ->
                VibrationEffect.createPredefined(VibrationEffect.EFFECT_HEAVY_CLICK)

            AndroidVibrationPattern.PREDEFINED_DOUBLE_CLICK ->
                VibrationEffect.createPredefined(VibrationEffect.EFFECT_DOUBLE_CLICK)

            AndroidVibrationPattern.WARNING_WAVEFORM ->
                if (vibrator.hasAmplitudeControl()) {
                    VibrationEffect.createWaveform(
                        longArrayOf(0L, 18L, 48L, 24L),
                        intArrayOf(0, 140, 0, 180),
                        -1,
                    )
                } else {
                    VibrationEffect.createPredefined(VibrationEffect.EFFECT_DOUBLE_CLICK)
                }

            AndroidVibrationPattern.ERROR_WAVEFORM ->
                if (vibrator.hasAmplitudeControl()) {
                    VibrationEffect.createWaveform(
                        longArrayOf(0L, 22L, 36L, 22L, 36L, 30L),
                        intArrayOf(0, 175, 0, 175, 0, 220),
                        -1,
                    )
                } else {
                    VibrationEffect.createPredefined(VibrationEffect.EFFECT_HEAVY_CLICK)
                }
        }

    private fun isSystemTouchFeedbackEnabled(): Boolean = try {
        @Suppress("DEPRECATION")
        Settings.System.getInt(
            appContext.contentResolver,
            Settings.System.HAPTIC_FEEDBACK_ENABLED,
            1,
        ) != 0
    } catch (_: Exception) {
        true
    }

    private fun AndroidHapticViewConstant.toPlatformConstant(): Int = when (this) {
        AndroidHapticViewConstant.CLOCK_TICK -> HapticFeedbackConstants.CLOCK_TICK
        AndroidHapticViewConstant.CONTEXT_CLICK -> HapticFeedbackConstants.CONTEXT_CLICK
        AndroidHapticViewConstant.VIRTUAL_KEY -> HapticFeedbackConstants.VIRTUAL_KEY
        AndroidHapticViewConstant.LONG_PRESS -> HapticFeedbackConstants.LONG_PRESS
        AndroidHapticViewConstant.CONFIRM -> HapticFeedbackConstants.CONFIRM
        AndroidHapticViewConstant.REJECT -> HapticFeedbackConstants.REJECT
    }
}
