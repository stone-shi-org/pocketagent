package com.shifamily.pocketagent.core

/**
 * Launcher App Icon Shortcuts registered via `res/xml/shortcuts.xml` and
 * `ShortcutManagerCompat` (PA-384, mirroring iOS `HomeQuickActions.swift` in PA-357).
 *
 * Order matches the 4 launcher slots (Android launchers typically cap visible slots at 4):
 * 1. Quick Capture (`pocketagent://native-capture`)
 * 2. Voice Mode (`pocketagent://voice-mode`)
 * 3. Attention Inbox (`pocketagent://inbox`)
 * 4. Scan Document (`pocketagent://scan-document`)
 *
 * All 4 route through [DeepLinkRouter] and are strictly deferred in [DeferredUnlockBuffer]
 * while App Lock is active.
 */
enum class HomeQuickAction(
    val shortcutId: String,
    val shortLabel: String,
    val longLabel: String,
    val subtitle: String,
    val quickAction: QuickAction,
    val rank: Int,
) {
    QUICK_CAPTURE(
        shortcutId = "native_quick_capture",
        shortLabel = "Quick Capture",
        longLabel = "Quick Capture & Voice Memo",
        subtitle = "Note or voice memo",
        quickAction = QuickAction.NATIVE_CAPTURE,
        rank = 0,
    ),
    VOICE_MODE(
        shortcutId = "voice_mode",
        shortLabel = "Voice Mode",
        longLabel = "Full-Screen Voice Mode",
        subtitle = "Full-screen hands-free voice",
        quickAction = QuickAction.VOICE_MODE,
        rank = 1,
    ),
    ATTENTION_INBOX(
        shortcutId = "attention_inbox",
        shortLabel = "Attention Inbox",
        longLabel = "Open Attention & Triage Inbox",
        subtitle = "Approvals, CI & daily digest",
        quickAction = QuickAction.OPEN_INBOX,
        rank = 2,
    ),
    SCAN_DOCUMENT(
        shortcutId = "scan_document",
        shortLabel = "Scan Document",
        longLabel = "Scan Document to Notes",
        subtitle = "Scan PDF or whiteboard",
        quickAction = QuickAction.SCAN_DOCUMENT,
        rank = 3,
    );

    val deepLinkUri: String
        get() = "pocketagent://${quickAction.wireName}"

    val deepLink: PocketAgentDeepLink
        get() = PocketAgentDeepLink.RunQuickAction(action = quickAction, hostId = null)

    companion object {
        const val EXTRA_SHORTCUT_ID: String = "com.shifamily.pocketagent.extra.SHORTCUT_ID"

        fun fromShortcutId(id: String?): HomeQuickAction? {
            if (id.isNullOrBlank()) return null
            val trimmed = id.trim()
            return entries.firstOrNull {
                it.shortcutId == trimmed || it.legacyTypeId() == trimmed
            }
        }

        fun fromQuickAction(action: QuickAction): HomeQuickAction? =
            entries.firstOrNull { it.quickAction == action }

        /**
         * Resolves a launcher shortcut ID and/or intent URI into a validated [PocketAgentDeepLink].
         *
         * Checks the closed [HomeQuickAction] catalog first, then falls back to a validated
         * `pocketagent://` URI while strictly refusing `OpenSwitcher`, `PrefillServer`, and
         * `PairServer` from shortcut intents.
         */
        fun resolveDeepLink(
            shortcutId: String?,
            fallbackUri: String? = null,
        ): PocketAgentDeepLink? {
            val matched = fromShortcutId(shortcutId)
            if (matched != null) {
                val hostId = extractOptionalHostId(fallbackUri)
                return PocketAgentDeepLink.RunQuickAction(action = matched.quickAction, hostId = hostId)
            }
            val parsed = PocketAgentDeepLink.parse(fallbackUri) ?: return null
            return when (parsed) {
                is PocketAgentDeepLink.RunQuickAction,
                is PocketAgentDeepLink.OpenRoute,
                is PocketAgentDeepLink.OpenSpotlightTarget,
                is PocketAgentDeepLink.OpenDiffViewer,
                is PocketAgentDeepLink.OpenPdfAnnotator,
                is PocketAgentDeepLink.HandoffRoute,
                -> parsed

                PocketAgentDeepLink.OpenSwitcher,
                is PocketAgentDeepLink.PrefillServer,
                is PocketAgentDeepLink.PairServer,
                -> null
            }
        }

        /**
         * Evaluates App Lock disposition for a launcher shortcut.
         * Strictly returns [AppLockAction.DEFER_UNTIL_UNLOCKED] while App Lock is active.
         */
        fun appLockDisposition(action: HomeQuickAction, isLocked: Boolean): AppLockAction =
            AppLockPolicy.evaluate(action.deepLink, isLocked = isLocked)

        private fun extractOptionalHostId(fallbackUri: String?): String? {
            val parsed = PocketAgentDeepLink.parse(fallbackUri) as? PocketAgentDeepLink.RunQuickAction
                ?: return null
            return parsed.hostId
        }
    }

    private fun legacyTypeId(): String = "com.shifamily.pocketagent.${quickAction.wireName}"
}
