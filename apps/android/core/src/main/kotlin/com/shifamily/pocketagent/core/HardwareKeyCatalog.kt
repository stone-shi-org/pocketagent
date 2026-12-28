package com.shifamily.pocketagent.core

import kotlinx.serialization.Serializable

/** Native keyboard shortcut menu groups (surfaced in the in-app HUD and Android Meta+/ helper). */
enum class HardwareKeyMenuGroup(val title: String) {
    POCKET_AGENT("PocketAgent"),
    NAVIGATION("Navigation"),
    SESSION("Session"),
    WINDOW("Window"),
}

/** Platform-neutral modifier flags for the closed hardware shortcut catalog. */
enum class HardwareKeyModifier {
    CTRL,
    META,
    SHIFT,
    ALT,
}

/** Platform-neutral key input mapped from Android `KeyEvent` and Compose `Key`. */
sealed class HardwareKeyInput {
    data object Escape : HardwareKeyInput()
    data class Character(val value: String) : HardwareKeyInput()
}

/**
 * Serialized detail payload dispatched to `window` via `pocketagent:native-key`.
 *
 * Matches `NativeKeyEventDetail` in `apps/web/src/native-bridge.ts`.
 */
@Serializable
data class NativeKeyEventPayload(
    val key: String,
    val code: String? = null,
    val ctrlKey: Boolean = false,
    val metaKey: Boolean = false,
    val altKey: Boolean = false,
    val shiftKey: Boolean = false,
    val sequence: String? = null,
    val source: String = "hardware",
)

/** Semantic action triggered by a matched hardware keyboard shortcut. */
sealed class HardwareKeyAction {
    data class ForwardToWeb(val payload: NativeKeyEventPayload) : HardwareKeyAction()
    data class SelectTab(val tab: NativeDockTab) : HardwareKeyAction()
    data object OpenCommandPalette : HardwareKeyAction()
    data object OpenGlobalSearch : HardwareKeyAction()
    data object Reload : HardwareKeyAction()
    data object NavigateBack : HardwareKeyAction()
    data object NewWindow : HardwareKeyAction()
    data object OpenServerSwitcher : HardwareKeyAction()
    data object ToggleShortcutHud : HardwareKeyAction()
    data object LockApp : HardwareKeyAction()
    data object ToggleWorkspaceInspector : HardwareKeyAction()
}

/**
 * Identifies which input surface currently holds keyboard focus when evaluating
 * closed-catalog hardware keyboard shortcuts (`PA-413`).
 */
enum class HardwareKeyFocusTarget {
    /** Default shell / WebView (not inside a focused terminal or inspector text field). */
    SHELL_OR_WEB,

    /** WebView xterm.js terminal is focused (`setTerminalFocused(true)`). */
    WEB_TERMINAL,

    /** Primary native `NativeTerminalScreen` canvas holds focus (and is not in selection mode). */
    PRIMARY_NATIVE_TERMINAL,

    /** Embedded Workspace Inspector paired PTY `NativeTerminalScreen` canvas holds focus. */
    INSPECTOR_PAIRED_TERMINAL,

    /** A text input inside the Workspace Inspector (e.g., Code Reader search field) holds focus. */
    INSPECTOR_TEXT_INPUT,
}

/**
 * Pure routing destination produced by [HardwareKeyRouterPolicy] for a matched [HardwareKeyAction].
 */
enum class HardwareKeyDispatchTarget {
    /** Deliver directly to the primary [NativeTerminalStore]. */
    PRIMARY_NATIVE_TERMINAL,

    /** Deliver directly to the active window's inspector paired [NativeTerminalStore]. */
    INSPECTOR_PAIRED_TERMINAL,

    /** Handle in the shell / WebView (tabs, switcher, reload, command palette, inspector toggle, lock). */
    SHELL,

    /** Do not intercept; let Android / Compose deliver the raw `KeyEvent` to the focused view/TextField. */
    PASS_THROUGH_TO_FOCUSED_VIEW,
}

/** Paired result of matching a hardware key event and resolving its dispatch target. */
data class HardwareKeyRoutedCommand(
    val spec: HardwareKeyCommandSpec,
    val dispatchTarget: HardwareKeyDispatchTarget,
)

/**
 * Pure-JVM focus resolution and hardware-key routing policy (`PA-413`).
 *
 * Ensures hardware keys typed inside an embedded Workspace Inspector paired PTY shell route
 * exclusively to the paired terminal (never interrupting a primary terminal or acting on the
 * shell/WebView), and prevents shell shortcuts from hijacking keys while an inspector text field
 * holds focus.
 */
object HardwareKeyRouterPolicy {
    /**
     * Resolves the live [HardwareKeyFocusTarget] from per-view focus flags and surface state.
     */
    fun resolveFocusTarget(
        isLocked: Boolean,
        isFastPathNativeSurface: Boolean,
        hasPrimaryNativeTerminal: Boolean,
        isPrimaryTerminalSelectionMode: Boolean,
        isPrimaryTerminalViewFocused: Boolean,
        isInspectorOpen: Boolean,
        isInspectorTerminalTabActive: Boolean,
        hasBoundPairedTerminal: Boolean,
        isPairedTerminalSelectionMode: Boolean,
        isPairedTerminalViewFocused: Boolean,
        isInspectorTextInputFocused: Boolean,
        isWebTerminalFocused: Boolean,
    ): HardwareKeyFocusTarget {
        if (isLocked) return HardwareKeyFocusTarget.SHELL_OR_WEB
        if (!isFastPathNativeSurface) {
            return if (isWebTerminalFocused) {
                HardwareKeyFocusTarget.WEB_TERMINAL
            } else {
                HardwareKeyFocusTarget.SHELL_OR_WEB
            }
        }
        if (isInspectorOpen && isInspectorTextInputFocused) {
            return HardwareKeyFocusTarget.INSPECTOR_TEXT_INPUT
        }
        if (isInspectorOpen &&
            isInspectorTerminalTabActive &&
            hasBoundPairedTerminal &&
            !isPairedTerminalSelectionMode &&
            isPairedTerminalViewFocused
        ) {
            return HardwareKeyFocusTarget.INSPECTOR_PAIRED_TERMINAL
        }
        if (hasPrimaryNativeTerminal && !isPrimaryTerminalSelectionMode) {
            if (isPrimaryTerminalViewFocused || !isInspectorOpen) {
                return HardwareKeyFocusTarget.PRIMARY_NATIVE_TERMINAL
            }
        }
        return HardwareKeyFocusTarget.SHELL_OR_WEB
    }

    /** True when [HardwareKeyCatalog.match] should treat terminal chords (`Ctrl+C/D/Z/L/R`) as active. */
    fun isTerminalFocused(focusTarget: HardwareKeyFocusTarget): Boolean = when (focusTarget) {
        HardwareKeyFocusTarget.WEB_TERMINAL,
        HardwareKeyFocusTarget.PRIMARY_NATIVE_TERMINAL,
        HardwareKeyFocusTarget.INSPECTOR_PAIRED_TERMINAL,
        -> true

        HardwareKeyFocusTarget.SHELL_OR_WEB,
        HardwareKeyFocusTarget.INSPECTOR_TEXT_INPUT,
        -> false
    }

    /** Resolves which subsystem should consume [action] given the active [focusTarget]. */
    fun resolveDispatchTarget(
        action: HardwareKeyAction,
        focusTarget: HardwareKeyFocusTarget,
    ): HardwareKeyDispatchTarget = when (focusTarget) {
        HardwareKeyFocusTarget.PRIMARY_NATIVE_TERMINAL -> when (action) {
            is HardwareKeyAction.ForwardToWeb,
            HardwareKeyAction.OpenCommandPalette,
            HardwareKeyAction.NavigateBack,
            -> HardwareKeyDispatchTarget.PRIMARY_NATIVE_TERMINAL

            else -> HardwareKeyDispatchTarget.SHELL
        }

        HardwareKeyFocusTarget.INSPECTOR_PAIRED_TERMINAL -> when (action) {
            is HardwareKeyAction.ForwardToWeb,
            HardwareKeyAction.OpenCommandPalette,
            HardwareKeyAction.NavigateBack,
            -> HardwareKeyDispatchTarget.INSPECTOR_PAIRED_TERMINAL

            else -> HardwareKeyDispatchTarget.SHELL
        }

        HardwareKeyFocusTarget.INSPECTOR_TEXT_INPUT -> when (action) {
            is HardwareKeyAction.ForwardToWeb,
            HardwareKeyAction.OpenCommandPalette,
            HardwareKeyAction.OpenGlobalSearch,
            HardwareKeyAction.Reload,
            HardwareKeyAction.NavigateBack,
            -> HardwareKeyDispatchTarget.PASS_THROUGH_TO_FOCUSED_VIEW

            else -> HardwareKeyDispatchTarget.SHELL
        }

        HardwareKeyFocusTarget.WEB_TERMINAL,
        HardwareKeyFocusTarget.SHELL_OR_WEB,
        -> HardwareKeyDispatchTarget.SHELL
    }

    /** Convenience pure function combining [HardwareKeyCatalog.match] and [resolveDispatchTarget]. */
    fun routeEvent(
        event: HardwareKeyEventInput,
        focusTarget: HardwareKeyFocusTarget,
        supportsMultiWindow: Boolean,
        isLocked: Boolean = false,
        isAppLockEnabled: Boolean = false,
    ): HardwareKeyRoutedCommand? {
        val spec = HardwareKeyCatalog.match(
            event = event,
            supportsMultiWindow = supportsMultiWindow,
            isTerminalFocused = isTerminalFocused(focusTarget),
            isLocked = isLocked,
            isAppLockEnabled = isAppLockEnabled,
        ) ?: return null
        return HardwareKeyRoutedCommand(
            spec = spec,
            dispatchTarget = resolveDispatchTarget(spec.action, focusTarget),
        )
    }
}

/** Single closed-catalog shortcut specification shared by Android key handlers and HUD groups. */
data class HardwareKeyCommandSpec(
    val id: String,
    val input: HardwareKeyInput,
    val modifiers: Set<HardwareKeyModifier>,
    val discoverabilityTitle: String,
    val menuGroup: HardwareKeyMenuGroup,
    val action: HardwareKeyAction,
    val multiWindowOnly: Boolean = false,
    val terminalFocusedOnly: Boolean = false,
    val appLockEnabledOnly: Boolean = false,
    val contextNote: String? = null,
)

/** Renderable shortcut row for the in-app tablet/foldable/DeX Keyboard Shortcut HUD. */
data class HardwareKeyHudEntry(
    val id: String,
    val title: String,
    val keycaps: List<String>,
    val contextNote: String? = null,
)

/** Grouped section rendered inside the Keyboard Shortcut Discoverability HUD. */
data class HardwareKeyHudSection(
    val group: HardwareKeyMenuGroup,
    val entries: List<HardwareKeyHudEntry>,
)

/** Platform-neutral representation of a hardware key-down event for pure JVM catalog matching. */
data class HardwareKeyEventInput(
    val input: HardwareKeyInput,
    val ctrlPressed: Boolean = false,
    val metaPressed: Boolean = false,
    val shiftPressed: Boolean = false,
    val altPressed: Boolean = false,
    val repeatCount: Int = 0,
) {
    val modifiers: Set<HardwareKeyModifier>
        get() = buildSet {
            if (ctrlPressed) add(HardwareKeyModifier.CTRL)
            if (metaPressed) add(HardwareKeyModifier.META)
            if (shiftPressed) add(HardwareKeyModifier.SHIFT)
            if (altPressed) add(HardwareKeyModifier.ALT)
        }
}

/**
 * Pure JVM source of truth for PocketAgent's closed Android hardware keyboard shortcut catalog.
 *
 * Covers:
 * - Session / Terminal: `Esc`, and `Ctrl+C`, `Ctrl+D`, `Ctrl+Z`, `Ctrl+L`, `Ctrl+R` (strictly
 *   when a terminal / xterm is focused so browser copy/undo/defaults keep working in transcripts
 *   and prompt inputs)
 * - Navigation: `Ctrl+K` (Quick Search / Command, or terminal clear fallback), `Ctrl+R` (Reload when not in terminal; `Meta+R` always),
 *   `Ctrl+Shift+S` (Server Switcher), `Ctrl+[` (Back with web fallback)
 * - Window (tablet / unfolded foldable): `Ctrl+N` (New adjacent window)
 *
 * Also accepts `Meta` (`Cmd`) as a primary modifier alias for navigation/window shortcuts on
 * Bluetooth Apple/Chromebook keyboards. Blocks ALL shortcut routing while App Lock is active.
 */
object HardwareKeyCatalog {
    /**
     * Web fallback payload dispatched when `Ctrl+K` / `Meta+K` is invoked while no native
     * Command Palette sheet is active. In a focused terminal, `metaKey = true` triggers
     * `TerminalPage`'s `term.clear()` shortcut; elsewhere `ctrlKey = true` dispatches the
     * web fallback keydown.
     */
    fun commandPaletteFallbackWebPayload(isTerminalFocused: Boolean): NativeKeyEventPayload =
        if (isTerminalFocused) {
            NativeKeyEventPayload(
                key = "k",
                code = "KeyK",
                metaKey = true,
            )
        } else {
            NativeKeyEventPayload(
                key = "k",
                code = "KeyK",
                ctrlKey = true,
            )
        }

    /** Web fallback payload dispatched when `Ctrl+[` / `Meta+[` cannot go back in WebView history. */
    val navigateBackFallbackWebPayload: NativeKeyEventPayload = NativeKeyEventPayload(
        key = "[",
        code = "BracketLeft",
        ctrlKey = true,
    )

    val allSpecs: List<HardwareKeyCommandSpec> = listOf(
        // PocketAgent
        HardwareKeyCommandSpec(
            id = "ctrl-slash",
            input = HardwareKeyInput.Character("/"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Keyboard Shortcuts",
            menuGroup = HardwareKeyMenuGroup.POCKET_AGENT,
            action = HardwareKeyAction.ToggleShortcutHud,
            contextNote = "Also Meta+/",
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-shift-l",
            input = HardwareKeyInput.Character("l"),
            modifiers = setOf(HardwareKeyModifier.CTRL, HardwareKeyModifier.SHIFT),
            discoverabilityTitle = "Lock PocketAgent",
            menuGroup = HardwareKeyMenuGroup.POCKET_AGENT,
            action = HardwareKeyAction.LockApp,
            appLockEnabledOnly = true,
        ),

        // Navigation
        HardwareKeyCommandSpec(
            id = "ctrl-k",
            input = HardwareKeyInput.Character("k"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Quick Search / Command",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.OpenCommandPalette,
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-shift-f",
            input = HardwareKeyInput.Character("f"),
            modifiers = setOf(HardwareKeyModifier.CTRL, HardwareKeyModifier.SHIFT),
            discoverabilityTitle = "Global Search",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.OpenGlobalSearch,
            contextNote = "Also Meta+Shift+F",
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-r-reload",
            input = HardwareKeyInput.Character("r"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Reload",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.Reload,
            contextNote = "Outside terminal (or Meta+R)",
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-shift-s",
            input = HardwareKeyInput.Character("s"),
            modifiers = setOf(HardwareKeyModifier.CTRL, HardwareKeyModifier.SHIFT),
            discoverabilityTitle = "Server Switcher",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.OpenServerSwitcher,
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-left-bracket",
            input = HardwareKeyInput.Character("["),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Back",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.NavigateBack,
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-1",
            input = HardwareKeyInput.Character("1"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Home Tab",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.SelectTab(NativeDockTab.HOME),
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-2",
            input = HardwareKeyInput.Character("2"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Agents Tab",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.SelectTab(NativeDockTab.AGENTS),
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-3",
            input = HardwareKeyInput.Character("3"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Notes Tab",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.SelectTab(NativeDockTab.NOTES),
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-4",
            input = HardwareKeyInput.Character("4"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Hub Tab",
            menuGroup = HardwareKeyMenuGroup.NAVIGATION,
            action = HardwareKeyAction.SelectTab(NativeDockTab.HUB),
        ),

        // Window (tablets, unfolded foldables, and DeX)
        HardwareKeyCommandSpec(
            id = "ctrl-n",
            input = HardwareKeyInput.Character("n"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "New Window",
            menuGroup = HardwareKeyMenuGroup.WINDOW,
            action = HardwareKeyAction.NewWindow,
            multiWindowOnly = true,
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-alt-i",
            input = HardwareKeyInput.Character("i"),
            modifiers = setOf(HardwareKeyModifier.CTRL, HardwareKeyModifier.ALT),
            discoverabilityTitle = "Toggle Inspector",
            menuGroup = HardwareKeyMenuGroup.WINDOW,
            action = HardwareKeyAction.ToggleWorkspaceInspector,
            multiWindowOnly = true,
            contextNote = "Also Meta+Alt+I",
        ),

        // Session / Terminal
        HardwareKeyCommandSpec(
            id = "esc",
            input = HardwareKeyInput.Escape,
            modifiers = emptySet(),
            discoverabilityTitle = "Escape",
            menuGroup = HardwareKeyMenuGroup.SESSION,
            action = HardwareKeyAction.ForwardToWeb(
                NativeKeyEventPayload(
                    key = "Escape",
                    code = "Escape",
                    sequence = "\u001b",
                ),
            ),
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-c",
            input = HardwareKeyInput.Character("c"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Interrupt",
            menuGroup = HardwareKeyMenuGroup.SESSION,
            action = HardwareKeyAction.ForwardToWeb(
                NativeKeyEventPayload(
                    key = "c",
                    code = "KeyC",
                    ctrlKey = true,
                    sequence = "\u0003",
                ),
            ),
            terminalFocusedOnly = true,
            contextNote = "Terminal focused",
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-d",
            input = HardwareKeyInput.Character("d"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "EOF",
            menuGroup = HardwareKeyMenuGroup.SESSION,
            action = HardwareKeyAction.ForwardToWeb(
                NativeKeyEventPayload(
                    key = "d",
                    code = "KeyD",
                    ctrlKey = true,
                    sequence = "\u0004",
                ),
            ),
            terminalFocusedOnly = true,
            contextNote = "Terminal focused",
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-z",
            input = HardwareKeyInput.Character("z"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Suspend",
            menuGroup = HardwareKeyMenuGroup.SESSION,
            action = HardwareKeyAction.ForwardToWeb(
                NativeKeyEventPayload(
                    key = "z",
                    code = "KeyZ",
                    ctrlKey = true,
                    sequence = "\u001a",
                ),
            ),
            terminalFocusedOnly = true,
            contextNote = "Terminal focused",
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-l",
            input = HardwareKeyInput.Character("l"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "Clear",
            menuGroup = HardwareKeyMenuGroup.SESSION,
            action = HardwareKeyAction.ForwardToWeb(
                NativeKeyEventPayload(
                    key = "l",
                    code = "KeyL",
                    ctrlKey = true,
                    sequence = "\u000c",
                ),
            ),
            terminalFocusedOnly = true,
            contextNote = "Terminal focused",
        ),
        HardwareKeyCommandSpec(
            id = "ctrl-r-history",
            input = HardwareKeyInput.Character("r"),
            modifiers = setOf(HardwareKeyModifier.CTRL),
            discoverabilityTitle = "History Search",
            menuGroup = HardwareKeyMenuGroup.SESSION,
            action = HardwareKeyAction.ForwardToWeb(
                NativeKeyEventPayload(
                    key = "r",
                    code = "KeyR",
                    ctrlKey = true,
                    sequence = "\u0012",
                ),
            ),
            terminalFocusedOnly = true,
            contextNote = "Terminal focused",
        ),
    )

    private val specsById: Map<String, HardwareKeyCommandSpec> = allSpecs.associateBy { it.id }

    fun specs(
        supportsMultiWindow: Boolean,
        isLocked: Boolean = false,
        isAppLockEnabled: Boolean = false,
    ): List<HardwareKeyCommandSpec> {
        if (!AppLockPolicy.allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLocked)) {
            return emptyList()
        }
        return allSpecs.filter {
            (!it.multiWindowOnly || supportsMultiWindow) &&
                (!it.appLockEnabledOnly || isAppLockEnabled)
        }
    }

    fun specs(
        group: HardwareKeyMenuGroup,
        supportsMultiWindow: Boolean,
        isLocked: Boolean = false,
        isAppLockEnabled: Boolean = false,
    ): List<HardwareKeyCommandSpec> =
        specs(
            supportsMultiWindow = supportsMultiWindow,
            isLocked = isLocked,
            isAppLockEnabled = isAppLockEnabled,
        ).filter { it.menuGroup == group }

    fun spec(id: String, isLocked: Boolean = false): HardwareKeyCommandSpec? {
        if (!AppLockPolicy.allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLocked)) {
            return null
        }
        return specsById[id]
    }

    /** Formats a shortcut's modifier and key tokens for HUD keycap badges. */
    fun keycapLabels(spec: HardwareKeyCommandSpec): List<String> = buildList {
        if (HardwareKeyModifier.CTRL in spec.modifiers) add("Ctrl")
        if (HardwareKeyModifier.META in spec.modifiers) add("Meta")
        if (HardwareKeyModifier.ALT in spec.modifiers) add("Alt")
        if (HardwareKeyModifier.SHIFT in spec.modifiers) add("Shift")
        when (val input = spec.input) {
            HardwareKeyInput.Escape -> add("Esc")
            is HardwareKeyInput.Character -> add(
                if (input.value.length == 1 && input.value[0].isLetter()) {
                    input.value.uppercase()
                } else {
                    input.value
                },
            )
        }
    }

    /**
     * Builds ordered HUD sections (`PocketAgent`, `Navigation`, `Session`, `Window`) for the
     * tablet/foldable/DeX Keyboard Shortcut Discoverability HUD. Strictly empty while locked.
     */
    fun hudSections(
        supportsMultiWindow: Boolean,
        isAppLockEnabled: Boolean = false,
        isLocked: Boolean = false,
    ): List<HardwareKeyHudSection> {
        if (!AppLockPolicy.allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLocked)) {
            return emptyList()
        }
        val sections = ArrayList<HardwareKeyHudSection>(HardwareKeyMenuGroup.entries.size)
        for (group in HardwareKeyMenuGroup.entries) {
            val groupSpecs = specs(
                group = group,
                supportsMultiWindow = supportsMultiWindow,
                isLocked = isLocked,
                isAppLockEnabled = isAppLockEnabled,
            )
            if (groupSpecs.isEmpty()) continue
            sections.add(
                HardwareKeyHudSection(
                    group = group,
                    entries = groupSpecs.map { spec ->
                        HardwareKeyHudEntry(
                            id = spec.id,
                            title = spec.discoverabilityTitle,
                            keycaps = keycapLabels(spec),
                            contextNote = spec.contextNote,
                        )
                    },
                ),
            )
        }
        return sections
    }

    /**
     * Resolves a hardware key-down event against the closed catalog.
     *
     * Returns `null` when App Lock is active, when `repeatCount > 0`, when unexpected
     * modifier combinations (e.g. `Alt`) are held, or when the key is outside the catalog.
     */
    fun match(
        event: HardwareKeyEventInput,
        supportsMultiWindow: Boolean,
        isTerminalFocused: Boolean = false,
        isLocked: Boolean = false,
        isAppLockEnabled: Boolean = false,
    ): HardwareKeyCommandSpec? {
        if (!AppLockPolicy.allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLocked)) {
            return null
        }
        if (event.repeatCount > 0) {
            return null
        }

        val primaryAlt = (event.ctrlPressed xor event.metaPressed) && event.altPressed && !event.shiftPressed
        if (event.altPressed) {
            val ch = (event.input as? HardwareKeyInput.Character)?.value?.lowercase()
            return if (primaryAlt && ch == "i" && supportsMultiWindow) {
                specsById["ctrl-alt-i"]
            } else {
                null
            }
        }

        val ctrlOnly = event.ctrlPressed && !event.metaPressed && !event.shiftPressed
        val metaOnly = event.metaPressed && !event.ctrlPressed && !event.shiftPressed
        val primaryOnly = ctrlOnly || metaOnly
        val primaryShift = (event.ctrlPressed xor event.metaPressed) && event.shiftPressed
        val noMods = !event.ctrlPressed && !event.metaPressed && !event.shiftPressed

        return when (val input = event.input) {
            HardwareKeyInput.Escape -> if (noMods) specsById["esc"] else null

            is HardwareKeyInput.Character -> when (input.value.lowercase()) {
                "/" -> if (primaryOnly || primaryShift) specsById["ctrl-slash"] else null
                "c" -> if (ctrlOnly && isTerminalFocused) specsById["ctrl-c"] else null
                "d" -> if (ctrlOnly && isTerminalFocused) specsById["ctrl-d"] else null
                "z" -> if (ctrlOnly && isTerminalFocused) specsById["ctrl-z"] else null
                "l" -> when {
                    primaryShift && isAppLockEnabled -> specsById["ctrl-shift-l"]
                    ctrlOnly && isTerminalFocused -> specsById["ctrl-l"]
                    else -> null
                }
                "r" -> when {
                    ctrlOnly && isTerminalFocused -> specsById["ctrl-r-history"]
                    primaryOnly -> specsById["ctrl-r-reload"]
                    else -> null
                }

                "k" -> if (primaryOnly) specsById["ctrl-k"] else null
                "f" -> if (primaryShift) specsById["ctrl-shift-f"] else null
                "s" -> if (primaryShift) specsById["ctrl-shift-s"] else null
                "[" -> if (primaryOnly) specsById["ctrl-left-bracket"] else null
                "1" -> if (primaryOnly) specsById["ctrl-1"] else null
                "2" -> if (primaryOnly) specsById["ctrl-2"] else null
                "3" -> if (primaryOnly) specsById["ctrl-3"] else null
                "4" -> if (primaryOnly) specsById["ctrl-4"] else null
                "n" -> if (primaryOnly && supportsMultiWindow) specsById["ctrl-n"] else null
                else -> null
            }
        }
    }
}
