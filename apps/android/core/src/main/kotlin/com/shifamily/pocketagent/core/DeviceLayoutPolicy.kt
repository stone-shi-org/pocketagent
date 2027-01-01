package com.shifamily.pocketagent.core

/** Folding hinge state mapped from Jetpack WindowManager `FoldingFeature.State`. */
enum class FoldingFeatureState {
    FLAT,
    HALF_OPENED,
}

/** Folding hinge orientation mapped from Jetpack WindowManager `FoldingFeature.Orientation`. */
enum class FoldingFeatureOrientation {
    HORIZONTAL,
    VERTICAL,
}

/** Pure JVM snapshot of Jetpack WindowManager `FoldingFeature` metadata. */
data class FoldingFeatureSnapshot(
    val state: FoldingFeatureState,
    val orientation: FoldingFeatureOrientation,
    val isSeparating: Boolean = state == FoldingFeatureState.HALF_OPENED,
    val hingeTopDp: Int = 0,
    val hingeBottomDp: Int = 0,
    val hingeLeftDp: Int = 0,
    val hingeRightDp: Int = 0,
) {
    val hasValidHorizontalHingeBounds: Boolean
        get() = orientation == FoldingFeatureOrientation.HORIZONTAL &&
            hingeTopDp > 0 &&
            hingeBottomDp >= hingeTopDp

    val hasValidVerticalHingeBounds: Boolean
        get() = orientation == FoldingFeatureOrientation.VERTICAL &&
            hingeLeftDp > 0 &&
            hingeRightDp >= hingeLeftDp
}

/**
 * Classifies the live Android device layout state across phones (`pixel`),
 * foldables (`fold` closed / open / half-opened tabletop or book), and tablets (`tablet`).
 */
enum class DeviceLayoutKind(val wireValue: String) {
    PHONE("phone"),
    FOLD_CLOSED("fold-closed"),
    FOLD_OPEN("fold-open"),
    FOLD_HALF_OPENED_TABLETOP("fold-tabletop"),
    FOLD_HALF_OPENED_BOOK("fold-book"),
    TABLET("tablet"),
}

/**
 * Live responsive layout metadata computed from Jetpack WindowManager metrics
 * and `WindowInfoTracker` (`FoldingFeature`).
 */
data class DeviceLayoutProfile(
    val windowWidthDp: Int,
    val windowHeightDp: Int,
    val maxDisplayWidthDp: Int,
    val maxDisplayHeightDp: Int,
    val layoutKind: DeviceLayoutKind,
    val foldingFeature: FoldingFeatureSnapshot? = null,
    val isInMultiWindowMode: Boolean = false,
) {
    /** True when the current display (or active window) meets Material 3 Medium/Expanded (`>= 600dp`). */
    val isTabletOrExpanded: Boolean
        get() = maxDisplayWidthDp >= EXPANDED_WIDTH_DP || windowWidthDp >= EXPANDED_WIDTH_DP

    /** True when the foldable is half-opened with a horizontal hinge (tabletop posture). */
    val isTabletopPosture: Boolean
        get() = layoutKind == DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP

    /**
     * Exposed as `window.__pocketAgentNative.capabilities.multiWindow`.
     *
     * True on tablets and unfolded/half-opened foldables (and while already in split-screen),
     * false on standard phones and closed foldable cover screens (`< 600dp`).
     */
    val supportsMultiWindow: Boolean
        get() = when (layoutKind) {
            DeviceLayoutKind.TABLET,
            DeviceLayoutKind.FOLD_OPEN,
            DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP,
            DeviceLayoutKind.FOLD_HALF_OPENED_BOOK,
            -> true

            DeviceLayoutKind.PHONE,
            DeviceLayoutKind.FOLD_CLOSED,
            -> isInMultiWindowMode && maxDisplayWidthDp >= EXPANDED_WIDTH_DP
        }

    /** Platform advertised on `window.__pocketAgentNative.platform` and root CSS classes. */
    val bridgePlatform: BridgePlatform
        get() = if (supportsMultiWindow || isTabletOrExpanded) {
            BridgePlatform.ANDROID_TABLET
        } else {
            BridgePlatform.ANDROID
        }

    companion object {
        const val EXPANDED_WIDTH_DP: Int = 600
    }
}

/**
 * Physical Android device form factor used for hardware-specific defaults
 * such as enabling Native Fast-Path Home & Chat by default on Android tablets only (`PA-454`).
 */
enum class DeviceFormFactor(val wireValue: String) {
    PHONE("phone"),
    FOLDABLE("foldable"),
    TABLET("tablet"),
    OTHER("other"),
}

/**
 * Pure-JVM form-factor classifier separating Android tablets from phones, foldables
 * (including unfolded foldables whose `smallestScreenWidthDp >= 600`), and TV/Watch/Auto/PC.
 */
object DeviceFormFactorClassifier {
    const val TABLET_SMALLEST_WIDTH_DP: Int = DeviceLayoutProfile.EXPANDED_WIDTH_DP

    fun classify(
        smallestScreenWidthDp: Int,
        hasHingeAngleSensor: Boolean = false,
        hasObservedFoldingFeature: Boolean = false,
        isWatch: Boolean = false,
        isTelevision: Boolean = false,
        isAutomotive: Boolean = false,
        isDesktopOrPc: Boolean = false,
    ): DeviceFormFactor = when {
        isWatch || isTelevision || isAutomotive || isDesktopOrPc -> DeviceFormFactor.OTHER
        hasHingeAngleSensor || hasObservedFoldingFeature -> DeviceFormFactor.FOLDABLE
        smallestScreenWidthDp >= TABLET_SMALLEST_WIDTH_DP -> DeviceFormFactor.TABLET
        else -> DeviceFormFactor.PHONE
    }
}

/** Pure JVM classifier mapping WindowManager bounds and `FoldingFeature` into [DeviceLayoutProfile]. */
object DeviceLayoutClassifier {
    fun classify(
        windowWidthDp: Int,
        windowHeightDp: Int,
        maxDisplayWidthDp: Int = windowWidthDp,
        maxDisplayHeightDp: Int = windowHeightDp,
        foldingFeature: FoldingFeatureSnapshot? = null,
        isInMultiWindowMode: Boolean = false,
        hasObservedFoldingFeature: Boolean = false,
    ): DeviceLayoutProfile {
        val effectiveMaxW = maxOf(windowWidthDp, maxDisplayWidthDp)
        val effectiveMaxH = maxOf(windowHeightDp, maxDisplayHeightDp)

        val kind = when {
            foldingFeature != null -> when (foldingFeature.state) {
                FoldingFeatureState.FLAT -> DeviceLayoutKind.FOLD_OPEN
                FoldingFeatureState.HALF_OPENED -> when (foldingFeature.orientation) {
                    FoldingFeatureOrientation.HORIZONTAL -> DeviceLayoutKind.FOLD_HALF_OPENED_TABLETOP
                    FoldingFeatureOrientation.VERTICAL -> DeviceLayoutKind.FOLD_HALF_OPENED_BOOK
                }
            }

            effectiveMaxW >= DeviceLayoutProfile.EXPANDED_WIDTH_DP -> {
                if (hasObservedFoldingFeature) DeviceLayoutKind.FOLD_OPEN else DeviceLayoutKind.TABLET
            }

            hasObservedFoldingFeature -> DeviceLayoutKind.FOLD_CLOSED
            else -> DeviceLayoutKind.PHONE
        }

        return DeviceLayoutProfile(
            windowWidthDp = windowWidthDp,
            windowHeightDp = windowHeightDp,
            maxDisplayWidthDp = effectiveMaxW,
            maxDisplayHeightDp = effectiveMaxH,
            layoutKind = kind,
            foldingFeature = foldingFeature,
            isInMultiWindowMode = isInMultiWindowMode,
        )
    }
}
