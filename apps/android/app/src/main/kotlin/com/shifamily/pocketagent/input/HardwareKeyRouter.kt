package com.shifamily.pocketagent.input

import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import com.shifamily.pocketagent.core.AppLockGatedEvent
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.HardwareKeyAction
import com.shifamily.pocketagent.core.HardwareKeyCatalog
import com.shifamily.pocketagent.core.HardwareKeyCommandSpec
import com.shifamily.pocketagent.core.HardwareKeyEventInput
import com.shifamily.pocketagent.core.HardwareKeyInput
import com.shifamily.pocketagent.core.HardwareKeyMenuGroup
import com.shifamily.pocketagent.core.HardwareKeyModifier
import androidx.compose.ui.input.key.KeyEvent as ComposeKeyEvent

/**
 * Android hardware keyboard router translating `KeyEvent`s from `Activity.dispatchKeyEvent`,
 * `Activity.onKeyShortcut`, and Compose `Modifier.onPreviewKeyEvent` against the closed
 * [HardwareKeyCatalog].
 *
 * - Blocks ALL shortcuts when App Lock is active (`AppLockPolicy.allows(KEY_COMMAND, isLocked)`).
 * - Deduplicates events by `(eventTime, keyCode, metaState)` so a single keypress can never
 *   fire twice across Compose preview and Activity `onKeyShortcut`.
 * - Populates Android's native `Meta+/` Keyboard Shortcuts Helper (`onProvideKeyboardShortcuts`).
 */
class HardwareKeyRouter {
    private var lastHandledKey: Triple<Long, Int, Int>? = null

    fun handleAndroidKeyEvent(
        event: KeyEvent,
        supportsMultiWindow: Boolean,
        isTerminalFocused: Boolean,
        isLocked: Boolean,
        isAppLockEnabled: Boolean = false,
        onAction: (HardwareKeyAction) -> Boolean,
    ): Boolean {
        if (event.action != KeyEvent.ACTION_DOWN) return false
        if (!AppLockPolicy.allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLocked)) {
            return false
        }

        val eventKey = Triple(event.eventTime, event.keyCode, event.metaState)
        if (lastHandledKey == eventKey) {
            return true
        }

        val mapped = toCatalogInput(event) ?: return false
        val spec = HardwareKeyCatalog.match(
            event = mapped,
            supportsMultiWindow = supportsMultiWindow,
            isTerminalFocused = isTerminalFocused,
            isLocked = isLocked,
            isAppLockEnabled = isAppLockEnabled,
        ) ?: return false

        val handled = onAction(spec.action)
        if (handled) {
            lastHandledKey = eventKey
        }
        return handled
    }

    fun handleComposeKeyEvent(
        composeEvent: ComposeKeyEvent,
        supportsMultiWindow: Boolean,
        isTerminalFocused: Boolean,
        isLocked: Boolean,
        isAppLockEnabled: Boolean = false,
        onAction: (HardwareKeyAction) -> Boolean,
    ): Boolean = handleAndroidKeyEvent(
        event = composeEvent.nativeKeyEvent,
        supportsMultiWindow = supportsMultiWindow,
        isTerminalFocused = isTerminalFocused,
        isLocked = isLocked,
        isAppLockEnabled = isAppLockEnabled,
        onAction = onAction,
    )

    /** Builds grouped shortcut entries for Android's `Meta+/` Keyboard Shortcuts overlay on tablets & DeX. */
    fun buildKeyboardShortcutGroups(
        supportsMultiWindow: Boolean,
        isLocked: Boolean,
        isAppLockEnabled: Boolean = false,
    ): List<KeyboardShortcutGroup> {
        if (!AppLockPolicy.allows(AppLockGatedEvent.KEY_COMMAND, isLocked = isLocked)) {
            return emptyList()
        }
        val groups = ArrayList<KeyboardShortcutGroup>()
        for (group in HardwareKeyMenuGroup.entries) {
            val specs = HardwareKeyCatalog.specs(
                group = group,
                supportsMultiWindow = supportsMultiWindow,
                isLocked = isLocked,
                isAppLockEnabled = isAppLockEnabled,
            )
            if (specs.isEmpty()) continue
            val items = specs.mapNotNull { toShortcutInfo(it) }
            if (items.isNotEmpty()) {
                groups.add(KeyboardShortcutGroup(group.title, items))
            }
        }
        return groups
    }

    private fun toCatalogInput(event: KeyEvent): HardwareKeyEventInput? {
        val input: HardwareKeyInput = when (event.keyCode) {
            KeyEvent.KEYCODE_ESCAPE -> HardwareKeyInput.Escape
            KeyEvent.KEYCODE_SLASH -> HardwareKeyInput.Character("/")
            KeyEvent.KEYCODE_C -> HardwareKeyInput.Character("c")
            KeyEvent.KEYCODE_D -> HardwareKeyInput.Character("d")
            KeyEvent.KEYCODE_Z -> HardwareKeyInput.Character("z")
            KeyEvent.KEYCODE_L -> HardwareKeyInput.Character("l")
            KeyEvent.KEYCODE_R -> HardwareKeyInput.Character("r")
            KeyEvent.KEYCODE_K -> HardwareKeyInput.Character("k")
            KeyEvent.KEYCODE_F -> HardwareKeyInput.Character("f")
            KeyEvent.KEYCODE_S -> HardwareKeyInput.Character("s")
            KeyEvent.KEYCODE_N -> HardwareKeyInput.Character("n")
            KeyEvent.KEYCODE_I -> HardwareKeyInput.Character("i")
            KeyEvent.KEYCODE_O -> HardwareKeyInput.Character("o")
            KeyEvent.KEYCODE_M -> HardwareKeyInput.Character("m")
            KeyEvent.KEYCODE_P -> HardwareKeyInput.Character("p")
            KeyEvent.KEYCODE_T -> HardwareKeyInput.Character("t")
            KeyEvent.KEYCODE_V -> HardwareKeyInput.Character("v")
            KeyEvent.KEYCODE_W -> HardwareKeyInput.Character("w")
            KeyEvent.KEYCODE_LEFT_BRACKET -> HardwareKeyInput.Character("[")
            KeyEvent.KEYCODE_RIGHT_BRACKET -> HardwareKeyInput.Character("]")
            KeyEvent.KEYCODE_1 -> HardwareKeyInput.Character("1")
            KeyEvent.KEYCODE_2 -> HardwareKeyInput.Character("2")
            KeyEvent.KEYCODE_3 -> HardwareKeyInput.Character("3")
            KeyEvent.KEYCODE_4 -> HardwareKeyInput.Character("4")
            else -> return null
        }
        return HardwareKeyEventInput(
            input = input,
            ctrlPressed = event.isCtrlPressed,
            metaPressed = event.isMetaPressed,
            shiftPressed = event.isShiftPressed,
            altPressed = event.isAltPressed,
            repeatCount = event.repeatCount,
        )
    }

    private fun toShortcutInfo(spec: HardwareKeyCommandSpec): KeyboardShortcutInfo? {
        val keyCode = when (val input = spec.input) {
            HardwareKeyInput.Escape -> KeyEvent.KEYCODE_ESCAPE
            is HardwareKeyInput.Character -> when (input.value.lowercase()) {
                "/" -> KeyEvent.KEYCODE_SLASH
                "c" -> KeyEvent.KEYCODE_C
                "d" -> KeyEvent.KEYCODE_D
                "z" -> KeyEvent.KEYCODE_Z
                "l" -> KeyEvent.KEYCODE_L
                "r" -> KeyEvent.KEYCODE_R
                "k" -> KeyEvent.KEYCODE_K
                "f" -> KeyEvent.KEYCODE_F
                "s" -> KeyEvent.KEYCODE_S
                "n" -> KeyEvent.KEYCODE_N
                "i" -> KeyEvent.KEYCODE_I
                "o" -> KeyEvent.KEYCODE_O
                "m" -> KeyEvent.KEYCODE_M
                "p" -> KeyEvent.KEYCODE_P
                "t" -> KeyEvent.KEYCODE_T
                "v" -> KeyEvent.KEYCODE_V
                "w" -> KeyEvent.KEYCODE_W
                "[" -> KeyEvent.KEYCODE_LEFT_BRACKET
                "]" -> KeyEvent.KEYCODE_RIGHT_BRACKET
                "1" -> KeyEvent.KEYCODE_1
                "2" -> KeyEvent.KEYCODE_2
                "3" -> KeyEvent.KEYCODE_3
                "4" -> KeyEvent.KEYCODE_4
                else -> return null
            }
        }
        var modifiers = 0
        if (HardwareKeyModifier.CTRL in spec.modifiers) modifiers = modifiers or KeyEvent.META_CTRL_ON
        if (HardwareKeyModifier.META in spec.modifiers) modifiers = modifiers or KeyEvent.META_META_ON
        if (HardwareKeyModifier.SHIFT in spec.modifiers) modifiers = modifiers or KeyEvent.META_SHIFT_ON
        if (HardwareKeyModifier.ALT in spec.modifiers) modifiers = modifiers or KeyEvent.META_ALT_ON
        return KeyboardShortcutInfo(spec.discoverabilityTitle, keyCode, modifiers)
    }
}
