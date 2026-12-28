package com.shifamily.pocketagent.core

import java.net.URI
import java.util.Base64
import kotlin.math.floor

// ---- Terminal Color & Palette (Matches `apps/web/src/terminal/create-terminal.ts`) ----

/** RGB triple for native Canvas terminal rendering without Android framework dependency. */
data class TerminalRgb(
    val r: Int,
    val g: Int,
    val b: Int,
) {
    /** Opaque 32-bit `0xAARRGGBB` integer suitable for Android `Paint.color` / `Color`. */
    val argbInt: Int
        get() = (0xFF shl 24) or ((r and 0xFF) shl 16) or ((g and 0xFF) shl 8) or (b and 0xFF)

    companion object {
        fun fromHex(hex: Int): TerminalRgb = TerminalRgb(
            r = (hex shr 16) and 0xFF,
            g = (hex shr 8) and 0xFF,
            b = hex and 0xFF,
        )
    }
}

/** Terminal foreground/background color supporting default, ANSI-16, xterm-256, and 24-bit truecolor. */
sealed class TerminalColor {
    data object DefaultForeground : TerminalColor()
    data object DefaultBackground : TerminalColor()
    data class Ansi16(val index: Int) : TerminalColor()
    data class Palette256(val index: Int) : TerminalColor()
    data class TrueColor(val r: Int, val g: Int, val b: Int) : TerminalColor()
}

/** Exact `#0b0e13` GitHub-Dark terminal palette shared with `apps/web/src/terminal/create-terminal.ts`. */
object TerminalPalette {
    val defaultBackground: TerminalRgb = TerminalRgb.fromHex(0x0B0E13)
    val defaultForeground: TerminalRgb = TerminalRgb.fromHex(0xE6EDF3)
    val cursor: TerminalRgb = TerminalRgb.fromHex(0x58A6FF)
    val selectionBackground: TerminalRgb = TerminalRgb.fromHex(0x264F78)

    val ansi16Colors: List<TerminalRgb> = listOf(
        TerminalRgb.fromHex(0x484F58), // 0 black
        TerminalRgb.fromHex(0xFF7B72), // 1 red
        TerminalRgb.fromHex(0x3FB950), // 2 green
        TerminalRgb.fromHex(0xD29922), // 3 yellow
        TerminalRgb.fromHex(0x58A6FF), // 4 blue
        TerminalRgb.fromHex(0xBC8CFF), // 5 magenta
        TerminalRgb.fromHex(0x39C5CF), // 6 cyan
        TerminalRgb.fromHex(0xB1BAC4), // 7 white
        TerminalRgb.fromHex(0x6E7681), // 8 brightBlack
        TerminalRgb.fromHex(0xFFA198), // 9 brightRed
        TerminalRgb.fromHex(0x56D364), // 10 brightGreen
        TerminalRgb.fromHex(0xE3B341), // 11 brightYellow
        TerminalRgb.fromHex(0x79C0FF), // 12 brightBlue
        TerminalRgb.fromHex(0xD2A8FF), // 13 brightMagenta
        TerminalRgb.fromHex(0x56D4DD), // 14 brightCyan
        TerminalRgb.fromHex(0xF0F6FC), // 15 brightWhite
    )

    private val cubeLevels: IntArray = intArrayOf(0, 95, 135, 175, 215, 255)

    fun resolve(color: TerminalColor, isBoldForeground: Boolean = false): TerminalRgb = when (color) {
        TerminalColor.DefaultForeground -> defaultForeground
        TerminalColor.DefaultBackground -> defaultBackground
        is TerminalColor.Ansi16 -> {
            var index = color.index and 0x0F
            if (isBoldForeground && index < 8) index += 8
            ansi16Colors[index]
        }

        is TerminalColor.Palette256 -> {
            val idx = color.index.coerceIn(0, 255)
            when {
                idx < 16 -> {
                    val effective = if (isBoldForeground && idx < 8) idx + 8 else idx
                    ansi16Colors[effective]
                }

                idx < 232 -> {
                    val offset = idx - 16
                    val rIdx = offset / 36
                    val gIdx = (offset % 36) / 6
                    val bIdx = offset % 6
                    TerminalRgb(
                        r = cubeLevels[rIdx],
                        g = cubeLevels[gIdx],
                        b = cubeLevels[bIdx],
                    )
                }

                else -> {
                    val gray = (8 + (idx - 232) * 10).coerceAtMost(255)
                    TerminalRgb(r = gray, g = gray, b = gray)
                }
            }
        }

        is TerminalColor.TrueColor -> TerminalRgb(
            r = color.r.coerceIn(0, 255),
            g = color.g.coerceIn(0, 255),
            b = color.b.coerceIn(0, 255),
        )
    }
}

// ---- Terminal Cell & Line Models ----

/** Bitmask flags for SGR cell attributes. */
object TerminalStyleFlags {
    const val NONE: Int = 0
    const val BOLD: Int = 1 shl 0
    const val DIM: Int = 1 shl 1
    const val ITALIC: Int = 1 shl 2
    const val UNDERLINE: Int = 1 shl 3
    const val INVERSE: Int = 1 shl 4
    const val HIDDEN: Int = 1 shl 5
    const val STRIKETHROUGH: Int = 1 shl 6
}

data class ResolvedTerminalColors(
    val foreground: TerminalRgb,
    val background: TerminalRgb,
    val hasNonDefaultBackground: Boolean,
)

data class TerminalCellAttributes(
    val foreground: TerminalColor = TerminalColor.DefaultForeground,
    val background: TerminalColor = TerminalColor.DefaultBackground,
    val flags: Int = TerminalStyleFlags.NONE,
) {
    val isBold: Boolean get() = (flags and TerminalStyleFlags.BOLD) != 0
    val isDim: Boolean get() = (flags and TerminalStyleFlags.DIM) != 0
    val isItalic: Boolean get() = (flags and TerminalStyleFlags.ITALIC) != 0
    val isUnderline: Boolean get() = (flags and TerminalStyleFlags.UNDERLINE) != 0
    val isInverse: Boolean get() = (flags and TerminalStyleFlags.INVERSE) != 0
    val isHidden: Boolean get() = (flags and TerminalStyleFlags.HIDDEN) != 0
    val isStrikethrough: Boolean get() = (flags and TerminalStyleFlags.STRIKETHROUGH) != 0

    fun withFlag(mask: Int): TerminalCellAttributes = copy(flags = flags or mask)
    fun withoutFlag(mask: Int): TerminalCellAttributes = copy(flags = flags and mask.inv())

    /** Resolves effective foreground and background RGB values honoring SGR `inverse`. */
    fun resolvedColors(): ResolvedTerminalColors {
        val rawFg = TerminalPalette.resolve(foreground, isBoldForeground = isBold)
        val rawBg = TerminalPalette.resolve(background, isBoldForeground = false)
        return if (isInverse) {
            ResolvedTerminalColors(
                foreground = rawBg,
                background = rawFg,
                hasNonDefaultBackground = true,
            )
        } else {
            ResolvedTerminalColors(
                foreground = rawFg,
                background = rawBg,
                hasNonDefaultBackground = background != TerminalColor.DefaultBackground,
            )
        }
    }

    companion object {
        val DEFAULT = TerminalCellAttributes()
    }
}

/**
 * One cell in the terminal grid. Uses a primitive `Int` Unicode code point for normal
 * characters with an optional [extended] string for combining sequences.
 */
data class TerminalCell(
    val codePoint: Int = 0x20,
    val extended: String? = null,
    /** `1` = normal cell, `2` = wide leading cell (CJK/emoji), `0` = wide trailing spacer. */
    val width: Byte = 1,
    val attributes: TerminalCellAttributes = TerminalCellAttributes.DEFAULT,
) {
    val isBlankSpace: Boolean
        get() = width == 1.toByte() && codePoint == 0x20 && extended == null

    val displayString: String
        get() {
            if (width == 0.toByte()) return ""
            if (extended != null) return extended
            return if (Character.isValidCodePoint(codePoint) &&
                !(codePoint in Character.MIN_SURROGATE.code..Character.MAX_SURROGATE.code)
            ) {
                String(Character.toChars(codePoint))
            } else {
                " "
            }
        }

    companion object {
        val BLANK = TerminalCell()

        fun blank(attributes: TerminalCellAttributes): TerminalCell =
            if (attributes == TerminalCellAttributes.DEFAULT) BLANK else TerminalCell(attributes = attributes)

        fun wideSpacer(attributes: TerminalCellAttributes): TerminalCell =
            TerminalCell(codePoint = 0x20, extended = null, width = 0, attributes = attributes)
    }
}

/** One logical row of terminal cells (inside the active grid or evicted to scrollback). */
class TerminalLine(
    var cells: Array<TerminalCell>,
    /** True when this row soft-wrapped from the preceding row (so selection copy joins without `\n`). */
    var isWrapped: Boolean = false,
) {
    constructor(cols: Int, fill: TerminalCell = TerminalCell.BLANK, isWrapped: Boolean = false) :
        this(Array(maxOf(1, cols)) { fill }, isWrapped)

    fun snapshotCopy(): TerminalLine = TerminalLine(cells.copyOf(), isWrapped)

    /** Plain text with trailing default spaces trimmed. */
    val plainText: String
        get() = plainText(trimTrailingSpaces = true)

    /** Plain text, optionally preserving trailing spaces (needed when the next row soft-wrapped from this one). */
    fun plainText(trimTrailingSpaces: Boolean): String {
        var lastNonBlank = cells.size - 1
        if (trimTrailingSpaces) {
            while (lastNonBlank >= 0) {
                val cell = cells[lastNonBlank]
                if (cell.width == 0.toByte() || !cell.isBlankSpace) break
                lastNonBlank -= 1
            }
        }
        if (lastNonBlank < 0) return ""
        val sb = StringBuilder(lastNonBlank + 1)
        for (col in 0..lastNonBlank) {
            val cell = cells[col]
            if (cell.width == 0.toByte()) continue
            if (cell.extended != null) {
                sb.append(cell.extended)
            } else if (cell.codePoint in 0x20..0xFFFF &&
                cell.codePoint !in Character.MIN_SURROGATE.code..Character.MAX_SURROGATE.code
            ) {
                sb.append(cell.codePoint.toChar())
            } else {
                sb.append(cell.displayString)
            }
        }
        return sb.toString()
    }

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is TerminalLine) return false
        return isWrapped == other.isWrapped && cells.contentEquals(other.cells)
    }

    override fun hashCode(): Int {
        var result = cells.contentHashCode()
        result = 31 * result + isWrapped.hashCode()
        return result
    }
}

// ---- O(1) Bounded Ring-Buffer Scrollback (Strictly Memory-Only) ----

/**
 * Bounded circular buffer of scrollback lines (default 5,000 lines).
 * Strictly memory-only — never written to disk, SharedPreferences, backups, or logs.
 * Eviction is strictly O(1) so fast streaming terminals maintain 120 Hz frame times.
 */
class TerminalScrollbackBuffer(
    maxLines: Int = DEFAULT_MAX_LINES,
) {
    val maxLines: Int = maxOf(0, maxLines)
    private var ring: Array<TerminalLine?> = arrayOfNulls(0)
    private var head: Int = 0
    private var allocated: Int = 0

    var count: Int = 0
        private set

    var totalEvictedLines: Int = 0
        private set

    val isEmpty: Boolean get() = count == 0

    fun append(line: TerminalLine) {
        if (maxLines == 0) {
            totalEvictedLines += 1
            return
        }
        if (ring.isEmpty()) {
            ring = arrayOfNulls(minOf(maxLines, INITIAL_CAPACITY))
        }
        if (count < maxLines) {
            if (count == ring.size) {
                growRing()
            }
            val slot = (head + count) % ring.size
            ring[slot] = line
            count += 1
            allocated = maxOf(allocated, count)
        } else {
            ring[head] = line
            head = (head + 1) % maxLines
            totalEvictedLines += 1
        }
    }

    private fun growRing() {
        val nextCap = minOf(maxLines, maxOf(INITIAL_CAPACITY, ring.size * 2))
        val next = arrayOfNulls<TerminalLine>(nextCap)
        for (i in 0 until count) {
            next[i] = ring[(head + i) % ring.size]
        }
        ring = next
        head = 0
    }

    fun lineAt(index: Int): TerminalLine? {
        if (index < 0 || index >= count || ring.isEmpty()) return null
        return ring[(head + index) % ring.size]
    }

    fun popLast(): TerminalLine? {
        if (count == 0 || ring.isEmpty()) return null
        val tailIndex = (head + count - 1) % ring.size
        val item = ring[tailIndex]
        ring[tailIndex] = null
        count -= 1
        if (count == 0) {
            head = 0
        }
        return item
    }

    /**
     * Immediately frees all scrollback references in memory (called on App Lock, logout,
     * server switch, server delete, dismiss, and `CSI 3 J`).
     */
    fun wipe() {
        ring.fill(null)
        ring = arrayOfNulls(0)
        head = 0
        count = 0
        allocated = 0
        totalEvictedLines = 0
    }

    companion object {
        const val DEFAULT_MAX_LINES: Int = 5_000
        private const val INITIAL_CAPACITY: Int = 64
    }
}

// ---- Grid Metrics & Resize Calculation ----

data class TerminalGridSize(
    val cols: Int,
    val rows: Int,
) {
    val clampedCols: Int get() = cols.coerceIn(TerminalGridCalculator.MIN_COLS, TerminalGridCalculator.MAX_COLS)
    val clampedRows: Int get() = rows.coerceIn(TerminalGridCalculator.MIN_ROWS, TerminalGridCalculator.MAX_ROWS)

    companion object {
        fun clamped(cols: Int, rows: Int): TerminalGridSize = TerminalGridSize(
            cols = cols.coerceIn(TerminalGridCalculator.MIN_COLS, TerminalGridCalculator.MAX_COLS),
            rows = rows.coerceIn(TerminalGridCalculator.MIN_ROWS, TerminalGridCalculator.MAX_ROWS),
        )
    }
}

/** Pure `cols x rows` resize calculation matching `packages/protocol/src/limits.ts`. */
object TerminalGridCalculator {
    const val MIN_COLS: Int = 2
    const val MAX_COLS: Int = 1_000
    const val MIN_ROWS: Int = 2
    const val MAX_ROWS: Int = 500

    fun calculate(
        viewportWidth: Double,
        viewportHeight: Double,
        cellWidth: Double,
        cellHeight: Double,
        horizontalInset: Double = 8.0,
        verticalInset: Double = 6.0,
    ): TerminalGridSize? {
        if (!viewportWidth.isFinite() || !viewportHeight.isFinite() ||
            !cellWidth.isFinite() || !cellHeight.isFinite() ||
            cellWidth <= 0.5 || cellHeight <= 0.5
        ) {
            return null
        }
        val usableWidth = viewportWidth - horizontalInset * 2.0
        val usableHeight = viewportHeight - verticalInset * 2.0
        if (usableWidth <= 0.0 || usableHeight <= 0.0) return null
        val rawCols = floor(usableWidth / cellWidth).toInt()
        val rawRows = floor(usableHeight / cellHeight).toInt()
        return TerminalGridSize.clamped(cols = rawCols, rows = rawRows)
    }
}

// ---- OSC 52 Clipboard Parser (Zero Logging, Refuses Read Queries) ----

/**
 * Pure OSC 52 decoder mirroring `apps/web/src/terminal/osc52.ts` and iOS `TerminalOSC52Parser`.
 *
 * Security invariants:
 * - Refuses clipboard read requests (`?`), returning `null` so remote shells can never
 *   exfiltrate local clipboard contents.
 * - Bounds decoded size to prevent unbounded memory pressure.
 * - Never logs, prints, or persists clipboard contents.
 */
object TerminalOsc52Parser {
    const val MAX_BASE64_PAYLOAD_BYTES: Int = 192 * 1024
    const val MAX_DECODED_UTF8_BYTES: Int = 128 * 1024

    fun decodePayload(payloadAfter52Semicolon: String): String? {
        val separator = payloadAfter52Semicolon.indexOf(';')
        if (separator < 0) return null
        val rawData = payloadAfter52Semicolon.substring(separator + 1)
        val trimmed = rawData.trim()
        if (trimmed.isEmpty() || trimmed == "?") return null
        if (trimmed.length > MAX_BASE64_PAYLOAD_BYTES) return null

        // Strip embedded ASCII whitespace (CR/LF/spaces) allowed in base64 streams.
        val compact = buildString(trimmed.length) {
            for (ch in trimmed) {
                if (!ch.isWhitespace()) append(ch)
            }
        }
        if (compact.isEmpty() || compact == "?") return null
        if (compact.toByteArray(Charsets.UTF_8).size > MAX_BASE64_PAYLOAD_BYTES) return null

        val decoded = try {
            Base64.getDecoder().decode(compact)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (decoded.isEmpty() || decoded.size > MAX_DECODED_UTF8_BYTES) return null

        val text = try {
            String(decoded, Charsets.UTF_8)
        } catch (_: Exception) {
            return null
        }
        return text.takeIf { it.isNotEmpty() }
    }
}

// ---- Terminal Key & Paste Encoders ----

enum class TerminalArrowDirection {
    UP,
    DOWN,
    RIGHT,
    LEFT,
}

sealed class TerminalSpecialKey {
    data object Escape : TerminalSpecialKey()
    data object Tab : TerminalSpecialKey()
    data object ShiftTab : TerminalSpecialKey()
    data object Enter : TerminalSpecialKey()
    data object Backspace : TerminalSpecialKey()
    data object Delete : TerminalSpecialKey()
    data object Home : TerminalSpecialKey()
    data object End : TerminalSpecialKey()
    data object PageUp : TerminalSpecialKey()
    data object PageDown : TerminalSpecialKey()
    data class Arrow(val direction: TerminalArrowDirection) : TerminalSpecialKey()
}

data class TerminalKeyModifiers(
    val shift: Boolean = false,
    val alt: Boolean = false,
    val ctrl: Boolean = false,
) {
    /**
     * Standard xterm CSI modifier parameter (`1 + shift(1) + alt(2) + ctrl(4)`),
     * or `null` when no modifiers are active.
     */
    val xtermModifierParam: Int?
        get() {
            val bits = (if (shift) 1 else 0) + (if (alt) 2 else 0) + (if (ctrl) 4 else 0)
            return if (bits > 0) 1 + bits else null
        }

    companion object {
        val NONE = TerminalKeyModifiers()
    }
}

/** Encodes hardware/soft keyboard presses and clipboard pastes into exact VT100/xterm bytes. */
object TerminalKeyEncoder {
    const val BRACKETED_PASTE_START: String = "\u001B[200~"
    const val BRACKETED_PASTE_END: String = "\u001B[201~"

    /** Matches `ctrlSequence()` in `apps/web/src/components/MobileKeyBar.tsx`. */
    fun ctrlSequence(key: String): String? {
        if (key.isEmpty()) return null
        val cp = key.codePointAt(0)
        if (Character.charCount(cp) != key.length) return null
        val lowerVal = if (cp in 0x41..0x5A) cp + 32 else cp
        if (lowerVal in 0x61..0x7A) {
            return (lowerVal - 96).toChar().toString()
        }
        return when (cp) {
            0x5B -> "\u001B" // Ctrl+[
            0x5C -> "\u001C" // Ctrl+\
            0x5D -> "\u001D" // Ctrl+]
            0x5E -> "\u001E" // Ctrl+^
            0x5F -> "\u001F" // Ctrl+_
            0x20, 0x40 -> "\u0000" // Ctrl+Space / Ctrl+@
            else -> null
        }
    }

    fun metaSequence(key: String): String = "\u001B$key"

    fun arrowSequence(
        direction: TerminalArrowDirection,
        applicationCursorMode: Boolean,
    ): String {
        val prefix = if (applicationCursorMode) "\u001BO" else "\u001B["
        return when (direction) {
            TerminalArrowDirection.UP -> "${prefix}A"
            TerminalArrowDirection.DOWN -> "${prefix}B"
            TerminalArrowDirection.RIGHT -> "${prefix}C"
            TerminalArrowDirection.LEFT -> "${prefix}D"
        }
    }

    /** Translates a plain VT100 arrow sequence (`\x1b[A..D`) to DECCKM (`\x1bOA..D`) when active. */
    fun applyApplicationCursorMode(sequence: String, applicationCursorMode: Boolean): String {
        if (!applicationCursorMode) return sequence
        return when (sequence) {
            "\u001B[A" -> "\u001BOA"
            "\u001B[B" -> "\u001BOB"
            "\u001B[C" -> "\u001BOC"
            "\u001B[D" -> "\u001BOD"
            else -> sequence
        }
    }

    fun specialKeySequence(
        key: TerminalSpecialKey,
        modifiers: TerminalKeyModifiers = TerminalKeyModifiers.NONE,
        applicationCursorMode: Boolean = false,
    ): String {
        val xtermMod = modifiers.xtermModifierParam
        return when (key) {
            TerminalSpecialKey.Escape -> if (modifiers.alt) "\u001B\u001B" else "\u001B"
            TerminalSpecialKey.Tab -> when {
                modifiers.shift -> if (modifiers.alt) "\u001B\u001B[Z" else "\u001B[Z"
                modifiers.alt -> "\u001B\t"
                else -> "\t"
            }

            TerminalSpecialKey.ShiftTab -> if (modifiers.alt) "\u001B\u001B[Z" else "\u001B[Z"
            TerminalSpecialKey.Enter -> if (modifiers.alt) "\u001B\r" else "\r"
            TerminalSpecialKey.Backspace -> when {
                modifiers.alt -> "\u001B\u007F"
                modifiers.ctrl -> "\u0008"
                else -> "\u007F"
            }

            TerminalSpecialKey.Delete ->
                if (xtermMod != null) "\u001B[3;${xtermMod}~" else "\u001B[3~"

            TerminalSpecialKey.Home -> when {
                xtermMod != null -> "\u001B[1;${xtermMod}H"
                applicationCursorMode -> "\u001BOH"
                else -> "\u001B[H"
            }

            TerminalSpecialKey.End -> when {
                xtermMod != null -> "\u001B[1;${xtermMod}F"
                applicationCursorMode -> "\u001BOF"
                else -> "\u001B[F"
            }

            TerminalSpecialKey.PageUp ->
                if (xtermMod != null) "\u001B[5;${xtermMod}~" else "\u001B[5~"

            TerminalSpecialKey.PageDown ->
                if (xtermMod != null) "\u001B[6;${xtermMod}~" else "\u001B[6~"

            is TerminalSpecialKey.Arrow -> {
                if (xtermMod != null) {
                    val finalChar = when (key.direction) {
                        TerminalArrowDirection.UP -> "A"
                        TerminalArrowDirection.DOWN -> "B"
                        TerminalArrowDirection.RIGHT -> "C"
                        TerminalArrowDirection.LEFT -> "D"
                    }
                    "\u001B[1;${xtermMod}$finalChar"
                } else {
                    arrowSequence(key.direction, applicationCursorMode)
                }
            }
        }
    }

    /** Encodes a hardware keyboard character chord (`Ctrl` and/or `Alt`). */
    fun hardwareCharacterSequence(
        characterText: String,
        modifiers: TerminalKeyModifiers,
    ): String? {
        if (characterText.isEmpty()) return null
        if (modifiers.ctrl) {
            val ctrl = ctrlSequence(characterText) ?: return null
            return if (modifiers.alt) metaSequence(ctrl) else ctrl
        }
        if (modifiers.alt) {
            val cp = characterText.codePointAt(0)
            if (Character.charCount(cp) != characterText.length) return null
            return metaSequence(characterText)
        }
        return null
    }

    /**
     * Formats pasted text for a PTY, normalizing newlines to `\r`. When bracketed paste
     * (`?2004h`) is active, strips every ESC (`0x1B`), all other C0 control characters
     * except `\t`, `\n`, and `\r`, `DEL` (`0x7F`), and C1 control characters (`0x80..0x9F`,
     * including 8-bit CSI `0x9B`) so no nested or split end marker (e.g. `ESC[20` +
     * `ESC[201~` + `1~`) or other escape sequence can survive inside the bracketed body.
     */
    fun formatPasteText(raw: String, bracketedPasteEnabled: Boolean): String {
        val normalized = raw.replace("\r\n", "\r").replace('\n', '\r')
        if (!bracketedPasteEnabled) return normalized
        val safeBody = StringBuilder(normalized.length)
        var i = 0
        while (i < normalized.length) {
            val cp = normalized.codePointAt(i)
            i += Character.charCount(cp)
            val isAllowedWhitespaceControl = cp == '\t'.code || cp == '\r'.code || cp == '\n'.code
            val isBlockedControl = (cp < 0x20 && !isAllowedWhitespaceControl) ||
                cp == 0x7F ||
                cp in 0x80..0x9F
            if (!isBlockedControl) {
                safeBody.appendCodePoint(cp)
            }
        }
        return "$BRACKETED_PASTE_START$safeBody$BRACKETED_PASTE_END"
    }

    /**
     * Returns `true` when a hardware key event's Right Alt (`AltGr`) produced a printable
     * composed character distinct from the un-Alted base character (e.g. `AltGr+Q` → `@` on
     * German layouts or `AltGr+E` → `€`), so the terminal emits that character verbatim
     * instead of prefixing it as a Meta (`ESC`) sequence.
     */
    fun isAltGrComposedCharacter(
        isAltRightPressed: Boolean,
        isAltLeftPressed: Boolean,
        isAltLatched: Boolean,
        isCtrlLatched: Boolean,
        composedUnicode: Int,
        baseUnicode: Int,
    ): Boolean {
        if (!isAltRightPressed || isAltLeftPressed || isAltLatched || isCtrlLatched) return false
        if (composedUnicode < 0x20 || composedUnicode == 0x7F || composedUnicode in 0x80..0x9F) return false
        return composedUnicode != baseUnicode
    }

    /**
     * Formats a diff/code-reader "Ask Agent" prompt reference for safe non-executing
     * insertion into a PTY terminal (strips CR/LF and control sequences so it NEVER
     * auto-submits or executes a shell command).
     */
    fun formatNonExecutingPromptReference(
        raw: String,
        bracketedPasteEnabled: Boolean,
    ): String? {
        val sb = StringBuilder(raw.length)
        var lastWasSpace = false
        var i = 0
        while (i < raw.length) {
            val cp = raw.codePointAt(i)
            i += Character.charCount(cp)
            if (cp == '\r'.code || cp == '\n'.code || cp == '\t'.code) {
                if (!lastWasSpace) {
                    sb.append(' ')
                    lastWasSpace = true
                }
                continue
            }
            if (cp < 0x20 || cp == 0x7F || cp in 0x80..0x9F) continue
            sb.appendCodePoint(cp)
            lastWasSpace = (cp == ' '.code)
        }
        val cleaned = sb.toString().trim()
        if (cleaned.isEmpty()) return null
        if (bracketedPasteEnabled) {
            return "$BRACKETED_PASTE_START$cleaned$BRACKETED_PASTE_END"
        }
        return cleaned
    }
}

/**
 * Pure state machine buffering Android IME composing text (swipe, voice, CJK, dead-key
 * candidates) strictly in memory until committed or finished, preventing duplicate PTY
 * writes on every [setComposingText] update.
 */
class TerminalImeComposer {
    /** Current uncommitted composing preview text (empty when not composing). */
    var composingText: String = ""
        private set

    val isComposing: Boolean
        get() = composingText.isNotEmpty()

    /** Replaces the local composing text without emitting anything to the PTY. `null`/empty cancels. */
    fun setComposingText(text: CharSequence?) {
        composingText = text?.toString().orEmpty()
    }

    /**
     * Replaces the current composing text with [text] and ends composition.
     * Returns the non-empty text to transmit to the PTY, or `null` if cancelled/empty.
     */
    fun commitText(text: CharSequence?): String? {
        composingText = ""
        return text?.toString()?.takeIf { it.isNotEmpty() }
    }

    /**
     * Commits any pending composing text once and clears the local composing buffer.
     * Returns `null` when no composing text is active.
     */
    fun finishComposingText(): String? {
        val pending = composingText
        composingText = ""
        return pending.takeIf { it.isNotEmpty() }
    }

    /** Discards any uncommitted composing text without emitting anything to the PTY. */
    fun cancel() {
        composingText = ""
    }

    /**
     * Handles a backspace / `deleteSurroundingText` request. When composing, trims up to
     * [beforeLength] trailing UTF-16 code units (never splitting a surrogate pair) from the
     * local composing buffer first, and returns the remaining number of `DEL` (`0x7F`) bytes
     * (clamped to [maxPtyBackspaces]) to forward to the PTY.
     */
    fun deleteSurroundingText(
        beforeLength: Int,
        afterLength: Int = 0,
        maxPtyBackspaces: Int = 64,
    ): Int {
        if (beforeLength <= 0) return 0
        var remaining = beforeLength
        if (composingText.isNotEmpty()) {
            var end = composingText.length
            while (remaining > 0 && end > 0) {
                val step = if (end >= 2 &&
                    Character.isLowSurrogate(composingText[end - 1]) &&
                    Character.isHighSurrogate(composingText[end - 2])
                ) {
                    2
                } else {
                    1
                }
                end -= step
                remaining = maxOf(0, remaining - step)
            }
            composingText = if (end == 0) "" else composingText.substring(0, end)
        }
        return remaining.coerceAtMost(maxOf(0, maxPtyBackspaces))
    }

    /**
     * Handles `deleteSurroundingTextInCodePoints`, trimming up to [beforeLength] trailing
     * Unicode code points from the local composing buffer before returning remaining PTY `DEL` count.
     */
    fun deleteSurroundingTextInCodePoints(
        beforeLength: Int,
        afterLength: Int = 0,
        maxPtyBackspaces: Int = 64,
    ): Int {
        if (beforeLength <= 0) return 0
        var remaining = beforeLength
        if (composingText.isNotEmpty()) {
            var end = composingText.length
            while (remaining > 0 && end > 0) {
                val cp = Character.codePointBefore(composingText, end)
                end -= Character.charCount(cp)
                remaining -= 1
            }
            composingText = if (end == 0) "" else composingText.substring(0, end)
        }
        return remaining.coerceAtMost(maxOf(0, maxPtyBackspaces))
    }
}

// ---- Selectable URL & Commit Hash Detector (Touch Selection Mode) ----

enum class TerminalSelectableTokenKind(val wireValue: String) {
    URL("url"),
    COMMIT_HASH("commitHash"),
}

data class TerminalSelectableToken(
    val kind: TerminalSelectableTokenKind,
    val value: String,
) {
    val id: String get() = "${kind.wireValue}:$value"
}

object TerminalSelectableTokenDetector {
    private val urlRegex = Regex("""https?://[^\s<>"'`\)\]\}]++""")
    private val hashRegex = Regex("""(?<![A-Za-z0-9_/-])[0-9a-f]{7,40}(?![A-Za-z0-9_/-])""")
    private const val TRAILING_PUNCTUATION = ".,;:!?"

    fun detect(text: String, maxTokens: Int = 16): List<TerminalSelectableToken> {
        if (text.isEmpty() || maxTokens <= 0) return emptyList()
        val results = ArrayList<TerminalSelectableToken>()
        val seen = HashSet<String>()

        for (match in urlRegex.findAll(text)) {
            if (results.size >= maxTokens) break
            var candidate = match.value
            while (candidate.isNotEmpty() && candidate.last() in TRAILING_PUNCTUATION) {
                candidate = candidate.dropLast(1)
            }
            val parsed = try {
                URI(candidate)
            } catch (_: Exception) {
                null
            } ?: continue
            val scheme = parsed.scheme?.lowercase()
            if ((scheme != "http" && scheme != "https") || parsed.host.isNullOrBlank()) continue
            val token = TerminalSelectableToken(TerminalSelectableTokenKind.URL, candidate)
            if (seen.add(token.id)) {
                results.add(token)
            }
        }

        for (match in hashRegex.findAll(text)) {
            if (results.size >= maxTokens) break
            val candidate = match.value
            val hasHexLetter = candidate.any { it in 'a'..'f' }
            if (!hasHexLetter && candidate.length != 40) continue
            val token = TerminalSelectableToken(TerminalSelectableTokenKind.COMMIT_HASH, candidate)
            if (seen.add(token.id)) {
                results.add(token)
            }
        }

        return results
    }
}

// ---- ANSI / VT100 / xterm-256 / Truecolor Screen Buffer Engine ----

data class TerminalSavedCursor(
    val row: Int = 0,
    val col: Int = 0,
    val attributes: TerminalCellAttributes = TerminalCellAttributes.DEFAULT,
    val originMode: Boolean = false,
    val autoWrap: Boolean = true,
    val useDecSpecialG0: Boolean = false,
    val useDecSpecialG1: Boolean = false,
    val activeCharsetG1: Boolean = false,
)

/** Output side-effects emitted by [TerminalBufferEngine.feed]. */
data class TerminalFeedEvents(
    /** Decoded OSC 52 clipboard writes (never logged; caller writes to clipboard only if unlocked). */
    val osc52ClipboardWrites: MutableList<String> = mutableListOf(),
    /** Updated OSC 0/2 window title if changed during this feed. */
    var windowTitle: String? = null,
    /** Terminal bell count observed (`BEL` 0x07). */
    var bellCount: Int = 0,
    /** Optional live DSR cursor position reply (`CSI row ; col R`) — strictly empty during replay. */
    val replies: MutableList<String> = mutableListOf(),
)

/**
 * Pure-Kotlin/JVM VT100 / xterm-256color / 24-bit truecolor terminal emulator with
 * alternate screen buffer (`vim`/`tmux`/`htop`), DEC scroll regions, bracketed paste,
 * overflow-safe CSI parameter parsing, O(1) OSC 52 buffering, and bounded O(1) strictly
 * memory-only scrollback (PA-407, mirroring iOS PA-394).
 */
class TerminalBufferEngine(
    cols: Int = DEFAULT_COLS,
    rows: Int = DEFAULT_ROWS,
    maxScrollbackLines: Int = TerminalScrollbackBuffer.DEFAULT_MAX_LINES,
) {
    var cols: Int = cols.coerceIn(TerminalGridCalculator.MIN_COLS, TerminalGridCalculator.MAX_COLS)
        private set

    var rows: Int = rows.coerceIn(TerminalGridCalculator.MIN_ROWS, TerminalGridCalculator.MAX_ROWS)
        private set

    var primaryGrid: ArrayList<TerminalLine> = createGrid(this.cols, this.rows)
        private set

    var alternateGrid: ArrayList<TerminalLine> = createGrid(this.cols, this.rows)
        private set

    val scrollback: TerminalScrollbackBuffer = TerminalScrollbackBuffer(maxLines = maxScrollbackLines)

    var isAlternateScreenActive: Boolean = false
        private set

    var cursorRow: Int = 0
        private set

    var cursorCol: Int = 0
        private set

    var pendingWrap: Boolean = false
        private set

    var cursorVisible: Boolean = true
        private set

    var currentAttributes: TerminalCellAttributes = TerminalCellAttributes.DEFAULT
        private set

    var scrollTop: Int = 0
        private set

    var scrollBottom: Int = this.rows - 1
        private set

    var originMode: Boolean = false
        private set

    var autoWrap: Boolean = true
        private set

    var insertMode: Boolean = false
        private set

    var applicationCursorMode: Boolean = false
        private set

    var applicationKeypadMode: Boolean = false
        private set

    var bracketedPasteMode: Boolean = false
        private set

    var windowTitle: String = ""
        private set

    /** Monotonic revision incremented on any visual mutation for 120 Hz dirty-flag rendering. */
    var revision: Long = 0L
        private set

    private var primarySavedCursor = TerminalSavedCursor()
    private var alternateSavedCursor = TerminalSavedCursor()
    private var primaryReturnCursor = TerminalSavedCursor()
    private var primaryCursorRowBeforeAlt: Int = 0

    private val tabStops = HashSet<Int>()
    private var useDecSpecialG0: Boolean = false
    private var useDecSpecialG1: Boolean = false
    private var activeCharsetG1: Boolean = false

    private enum class ParserState {
        GROUND,
        ESCAPE,
        ESCAPE_CHARSET_G0,
        ESCAPE_CHARSET_G1,
        CSI,
        OSC,
        OSC_ESCAPE,
        STRING_SKIP,
        STRING_SKIP_ESCAPE,
    }

    private var parserState: ParserState = ParserState.GROUND
    private val csiBuffer = StringBuilder()
    private var csiScalarCount: Int = 0
    private val oscBuffer = StringBuilder()
    private var oscScalarCount: Int = 0

    init {
        resetTabStops()
    }

    // ---- Grid Accessors ----

    val activeGrid: List<TerminalLine>
        get() = if (isAlternateScreenActive) alternateGrid else primaryGrid

    /** Total scrollable line count (scrollback + visible rows on primary; visible rows only on alt). */
    val totalLineCount: Int
        get() = if (isAlternateScreenActive) rows else (scrollback.count + rows)

    /** Number of scrollback lines currently accessible above row 0 of the active screen. */
    val activeScrollbackCount: Int
        get() = if (isAlternateScreenActive) 0 else scrollback.count

    /** Returns the line at [absoluteRow] in `0 until totalLineCount`. */
    fun lineAtAbsoluteRow(absoluteRow: Int): TerminalLine? {
        if (isAlternateScreenActive) {
            return alternateGrid.getOrNull(absoluteRow)
        }
        val sbCount = scrollback.count
        if (absoluteRow < sbCount) {
            return scrollback.lineAt(absoluteRow)
        }
        return primaryGrid.getOrNull(absoluteRow - sbCount)
    }

    /** Visible screen plain text joined with `\n`. */
    val visiblePlainText: String
        get() = activeGrid.joinToString("\n") { it.plainText }

    /** Extracts plain text across an inclusive range of absolute rows, honoring soft-wrapped lines. */
    fun extractPlainText(
        fromAbsoluteRow: Int = 0,
        toAbsoluteRow: Int? = null,
        maxChars: Int = 256 * 1024,
    ): String {
        val total = totalLineCount
        if (total <= 0) return ""
        val clampedStart = fromAbsoluteRow.coerceIn(0, total - 1)
        val clampedEnd = (toAbsoluteRow ?: (total - 1)).coerceIn(clampedStart, total - 1)
        val out = StringBuilder()
        for (idx in clampedStart..clampedEnd) {
            val line = lineAtAbsoluteRow(idx) ?: continue
            if (idx > clampedStart && !line.isWrapped) {
                out.append('\n')
            }
            val nextWrapped = idx < clampedEnd && (lineAtAbsoluteRow(idx + 1)?.isWrapped == true)
            out.append(line.plainText(trimTrailingSpaces = !nextWrapped))
            if (out.length >= maxChars) {
                return out.substring(out.length - maxChars)
            }
        }
        return out.toString()
    }

    /** Exports the recent tail of scrollback + visible screen for On-Device Summary or selection. */
    fun exportRecentPlainText(maxLines: Int = 500, maxChars: Int = 128 * 1024): String {
        val total = totalLineCount
        if (total <= 0) return ""
        val start = clampedSub(total, maxOf(1, maxLines), lowerBound = 0)
        return extractPlainText(fromAbsoluteRow = start, toAbsoluteRow = total - 1, maxChars = maxChars)
    }

    // ---- Feed Stream ----

    /**
     * Feeds raw UTF-8/UTF-16 terminal output into the state machine incrementally.
     * Set [isReplay] = `true` while applying `attached` replay chunks so stale DSR queries
     * in historical scrollback never emit synthetic replies into the live PTY.
     */
    fun feed(text: String, isReplay: Boolean = false): TerminalFeedEvents {
        val events = TerminalFeedEvents()
        if (text.isEmpty()) return events

        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            i += Character.charCount(cp)
            processCodePoint(cp, isReplay = isReplay, events = events)
        }
        revision += 1L
        return events
    }

    // ---- Resize, Reset & Wipe ----

    /**
     * Resizes both primary and alternate grids to [newCols] x [newRows], clamping cursor
     * and scroll regions cleanly while preserving visible lines around the cursor.
     */
    fun resize(cols: Int, rows: Int) {
        val clampedCols = cols.coerceIn(TerminalGridCalculator.MIN_COLS, TerminalGridCalculator.MAX_COLS)
        val clampedRows = rows.coerceIn(TerminalGridCalculator.MIN_ROWS, TerminalGridCalculator.MAX_ROWS)
        if (clampedCols == this.cols && clampedRows == this.rows) return

        val oldRows = this.rows

        val resizedPrimary = ArrayList<TerminalLine>(clampedRows)
        for (line in primaryGrid) {
            resizedPrimary.add(resizeLine(line, clampedCols))
        }
        if (clampedRows < oldRows) {
            val linesToTrim = oldRows - clampedRows
            // While the alternate screen is active (e.g. vim/htop with cursorRow at 0),
            // anchor primary-screen trimming against the primary screen's pre-alt cursor
            // and lowest non-blank row so recent output and the shell prompt are preserved
            // (and older top rows scroll into scrollback) instead of being dropped.
            val primaryAnchorRow = if (isAlternateScreenActive) {
                val lastNonBlank = resizedPrimary.indexOfLast { line ->
                    line.cells.any {
                        it.width != 0.toByte() &&
                            (!it.isBlankSpace || it.attributes.resolvedColors().hasNonDefaultBackground)
                    }
                }
                maxOf(primaryCursorRowBeforeAlt.coerceIn(0, oldRows - 1), lastNonBlank.coerceAtLeast(0))
            } else {
                cursorRow.coerceIn(0, oldRows - 1)
            }
            val pushFromTop = minOf(linesToTrim, maxOf(0, primaryAnchorRow - clampedRows + 1))
            if (pushFromTop > 0) {
                for (i in 0 until pushFromTop) {
                    scrollback.append(resizedPrimary[i])
                }
                resizedPrimary.subList(0, pushFromTop).clear()
                if (!isAlternateScreenActive) {
                    cursorRow = maxOf(0, cursorRow - pushFromTop)
                } else {
                    primaryCursorRowBeforeAlt = maxOf(0, primaryCursorRowBeforeAlt - pushFromTop)
                    primaryReturnCursor = primaryReturnCursor.copy(
                        row = maxOf(0, primaryReturnCursor.row - pushFromTop),
                        col = primaryReturnCursor.col.coerceIn(0, clampedCols - 1),
                    )
                }
                primarySavedCursor = primarySavedCursor.copy(
                    row = maxOf(0, primarySavedCursor.row - pushFromTop),
                    col = primarySavedCursor.col.coerceIn(0, clampedCols - 1),
                )
            }
            while (resizedPrimary.size > clampedRows) {
                resizedPrimary.removeAt(resizedPrimary.size - 1)
            }
        } else if (clampedRows > oldRows) {
            repeat(clampedRows - oldRows) {
                resizedPrimary.add(TerminalLine(clampedCols))
            }
        }
        primaryGrid = resizedPrimary

        val resizedAlt = ArrayList<TerminalLine>(clampedRows)
        for (line in alternateGrid) {
            resizedAlt.add(resizeLine(line, clampedCols))
        }
        while (resizedAlt.size > clampedRows) {
            resizedAlt.removeAt(resizedAlt.size - 1)
        }
        while (resizedAlt.size < clampedRows) {
            resizedAlt.add(TerminalLine(clampedCols))
        }
        alternateGrid = resizedAlt

        this.cols = clampedCols
        this.rows = clampedRows
        scrollTop = 0
        scrollBottom = clampedRows - 1
        cursorRow = cursorRow.coerceIn(0, clampedRows - 1)
        cursorCol = cursorCol.coerceIn(0, clampedCols - 1)
        pendingWrap = false
        resetTabStops()
        revision += 1L
    }

    /**
     * Clears scrollback and the currently visible rows (e.g. `Ctrl+K`) while preserving all
     * active terminal modes (alternate screen, bracketed paste, application cursor/keypad,
     * origin/wrap/insert modes, scroll regions, attributes, charsets, and window title).
     */
    fun clearScrollbackAndVisibleScreen() {
        scrollback.wipe()
        val blankCell = TerminalCell.blank(currentAttributes)
        if (isAlternateScreenActive) {
            alternateGrid = createGrid(cols, rows, blankCell)
        } else {
            primaryGrid = createGrid(cols, rows, blankCell)
        }
        cursorRow = if (originMode) scrollTop else 0
        cursorCol = 0
        pendingWrap = false
        revision += 1L
    }

    /** Resets terminal emulator state (e.g. on truncated replay or `ESC c` RIS). */
    fun reset(clearScrollback: Boolean = true) {
        if (clearScrollback) {
            scrollback.wipe()
        }
        primaryGrid = createGrid(cols, rows)
        alternateGrid = createGrid(cols, rows)
        isAlternateScreenActive = false
        cursorRow = 0
        cursorCol = 0
        pendingWrap = false
        cursorVisible = true
        currentAttributes = TerminalCellAttributes.DEFAULT
        scrollTop = 0
        scrollBottom = rows - 1
        originMode = false
        autoWrap = true
        insertMode = false
        applicationCursorMode = false
        applicationKeypadMode = false
        bracketedPasteMode = false
        useDecSpecialG0 = false
        useDecSpecialG1 = false
        activeCharsetG1 = false
        primarySavedCursor = TerminalSavedCursor()
        alternateSavedCursor = TerminalSavedCursor()
        primaryReturnCursor = TerminalSavedCursor()
        primaryCursorRowBeforeAlt = 0
        parserState = ParserState.GROUND
        clearCsiBuffer(trim = true)
        clearOscBuffer(trim = true)
        windowTitle = ""
        resetTabStops()
        revision += 1L
    }

    /**
     * Immediately wipes every terminal cell, alternate grid, scrollback line, parser buffer,
     * and window title from memory (called on dismiss, App Lock, logout, server switch/delete).
     */
    fun wipe() {
        scrollback.wipe()
        primaryGrid = createGrid(cols, rows)
        alternateGrid = createGrid(cols, rows)
        isAlternateScreenActive = false
        cursorRow = 0
        cursorCol = 0
        pendingWrap = false
        cursorVisible = true
        currentAttributes = TerminalCellAttributes.DEFAULT
        scrollTop = 0
        scrollBottom = rows - 1
        originMode = false
        autoWrap = true
        insertMode = false
        applicationCursorMode = false
        applicationKeypadMode = false
        bracketedPasteMode = false
        useDecSpecialG0 = false
        useDecSpecialG1 = false
        activeCharsetG1 = false
        primarySavedCursor = TerminalSavedCursor()
        alternateSavedCursor = TerminalSavedCursor()
        primaryReturnCursor = TerminalSavedCursor()
        primaryCursorRowBeforeAlt = 0
        parserState = ParserState.GROUND
        clearCsiBuffer(trim = true)
        clearOscBuffer(trim = true)
        windowTitle = ""
        resetTabStops()
        revision += 1L
    }

    private fun clearCsiBuffer(trim: Boolean) {
        for (i in 0 until csiBuffer.length) csiBuffer.setCharAt(i, '\u0000')
        csiBuffer.setLength(0)
        if (trim) csiBuffer.trimToSize()
        csiScalarCount = 0
    }

    private fun clearOscBuffer(trim: Boolean) {
        for (i in 0 until oscBuffer.length) oscBuffer.setCharAt(i, '\u0000')
        oscBuffer.setLength(0)
        if (trim) oscBuffer.trimToSize()
        oscScalarCount = 0
    }

    // ---- Parser State Machine ----

    private fun processCodePoint(cp: Int, isReplay: Boolean, events: TerminalFeedEvents) {
        when (parserState) {
            ParserState.GROUND -> when (cp) {
                0x1B -> parserState = ParserState.ESCAPE
                0x07 -> events.bellCount += 1
                0x08 -> {
                    pendingWrap = false
                    if (cursorCol > 0) cursorCol -= 1
                }

                0x09 -> advanceTab()
                0x0A, 0x0B, 0x0C -> lineFeed()
                0x0D -> {
                    pendingWrap = false
                    cursorCol = 0
                }

                0x0E -> activeCharsetG1 = true
                0x0F -> activeCharsetG1 = false
                in 0x00..0x06, in 0x10..0x1A, in 0x1C..0x1F, 0x7F -> Unit
                0x9B -> {
                    clearCsiBuffer(trim = false)
                    parserState = ParserState.CSI
                }

                0x9D -> {
                    clearOscBuffer(trim = false)
                    parserState = ParserState.OSC
                }

                else -> writePrintableCodePoint(cp)
            }

            ParserState.ESCAPE -> when (cp) {
                0x5B -> { // '['
                    clearCsiBuffer(trim = false)
                    parserState = ParserState.CSI
                }

                0x5D -> { // ']'
                    clearOscBuffer(trim = false)
                    parserState = ParserState.OSC
                }

                0x50, 0x5E, 0x5F -> parserState = ParserState.STRING_SKIP
                0x28 -> parserState = ParserState.ESCAPE_CHARSET_G0
                0x29 -> parserState = ParserState.ESCAPE_CHARSET_G1
                0x37 -> {
                    saveCursor()
                    parserState = ParserState.GROUND
                }

                0x38 -> {
                    restoreCursor()
                    parserState = ParserState.GROUND
                }

                0x44 -> {
                    lineFeed()
                    parserState = ParserState.GROUND
                }

                0x45 -> {
                    pendingWrap = false
                    cursorCol = 0
                    lineFeed()
                    parserState = ParserState.GROUND
                }

                0x48 -> {
                    tabStops.add(cursorCol)
                    parserState = ParserState.GROUND
                }

                0x4D -> {
                    reverseIndex()
                    parserState = ParserState.GROUND
                }

                0x63 -> {
                    reset(clearScrollback = true)
                    parserState = ParserState.GROUND
                }

                0x3D -> {
                    applicationKeypadMode = true
                    parserState = ParserState.GROUND
                }

                0x3E -> {
                    applicationKeypadMode = false
                    parserState = ParserState.GROUND
                }

                0x5C -> parserState = ParserState.GROUND
                0x1B -> parserState = ParserState.ESCAPE
                else -> parserState = ParserState.GROUND
            }

            ParserState.ESCAPE_CHARSET_G0 -> {
                useDecSpecialG0 = (cp == 0x30)
                parserState = ParserState.GROUND
            }

            ParserState.ESCAPE_CHARSET_G1 -> {
                useDecSpecialG1 = (cp == 0x30)
                parserState = ParserState.GROUND
            }

            ParserState.CSI -> {
                if (cp == 0x1B) {
                    parserState = ParserState.ESCAPE
                    return
                }
                if (cp == 0x18 || cp == 0x1A) {
                    parserState = ParserState.GROUND
                    return
                }
                if (cp < 0x20) {
                    when (cp) {
                        0x07 -> events.bellCount += 1
                        0x08 -> {
                            pendingWrap = false
                            if (cursorCol > 0) cursorCol -= 1
                        }

                        0x09 -> advanceTab()
                        0x0A, 0x0B, 0x0C -> lineFeed()
                        0x0D -> {
                            pendingWrap = false
                            cursorCol = 0
                        }
                    }
                    return
                }
                if (cp in 0x40..0x7E) {
                    val raw = csiBuffer.toString()
                    clearCsiBuffer(trim = false)
                    parserState = ParserState.GROUND
                    executeCsi(finalChar = cp.toChar(), paramsRaw = raw, isReplay = isReplay, events = events)
                } else if (csiScalarCount < MAX_CSI_PARAM_SCALARS) {
                    csiBuffer.appendCodePoint(cp)
                    csiScalarCount += 1
                }
            }

            ParserState.OSC -> when (cp) {
                0x07, 0x9C -> {
                    val raw = oscBuffer.toString()
                    clearOscBuffer(trim = false)
                    parserState = ParserState.GROUND
                    executeOsc(raw, isReplay = isReplay, events = events)
                }

                0x1B -> parserState = ParserState.OSC_ESCAPE
                else -> {
                    if (oscScalarCount < MAX_OSC_BUFFER_SCALARS) {
                        oscBuffer.appendCodePoint(cp)
                        oscScalarCount += 1
                    }
                }
            }

            ParserState.OSC_ESCAPE -> {
                if (cp == 0x5C) {
                    val raw = oscBuffer.toString()
                    clearOscBuffer(trim = false)
                    parserState = ParserState.GROUND
                    executeOsc(raw, isReplay = isReplay, events = events)
                } else {
                    clearOscBuffer(trim = false)
                    parserState = ParserState.ESCAPE
                    processCodePoint(cp, isReplay = isReplay, events = events)
                }
            }

            ParserState.STRING_SKIP -> {
                if (cp == 0x07 || cp == 0x9C) {
                    parserState = ParserState.GROUND
                } else if (cp == 0x1B) {
                    parserState = ParserState.STRING_SKIP_ESCAPE
                }
            }

            ParserState.STRING_SKIP_ESCAPE -> {
                if (cp == 0x5C) {
                    parserState = ParserState.GROUND
                } else if (cp != 0x1B) {
                    parserState = ParserState.STRING_SKIP
                }
            }
        }
    }

    // ---- Character Writing & Grid Mutations ----

    private fun mapDecCharset(cp: Int): Int {
        val activeSpecial = if (activeCharsetG1) useDecSpecialG1 else useDecSpecialG0
        if (!activeSpecial) return cp
        return when (cp) {
            0x60 -> 0x25C6 // ◆
            0x61 -> 0x2592 // ▒
            0x66 -> 0x00B0 // °
            0x67 -> 0x00B1 // ±
            0x6A -> 0x2518 // ┘
            0x6B -> 0x2510 // ┐
            0x6C -> 0x250C // ┌
            0x6D -> 0x2514 // └
            0x6E -> 0x253C // ┼
            0x71 -> 0x2500 // ─
            0x74 -> 0x251C // ├
            0x75 -> 0x2524 // ┤
            0x76 -> 0x2534 // ┴
            0x77 -> 0x252C // ┬
            0x78 -> 0x2502 // │
            0x79 -> 0x2264 // ≤
            0x7A -> 0x2265 // ≥
            0x7B -> 0x03C0 // π
            0x7C -> 0x2260 // ≠
            0x7D -> 0x00A3 // £
            0x7E -> 0x00B7 // ·
            else -> cp
        }
    }

    private fun writePrintableCodePoint(rawCp: Int) {
        if (rawCp in Character.MIN_SURROGATE.code..Character.MAX_SURROGATE.code) return
        val cp = mapDecCharset(rawCp)
        val charWidth = displayWidth(cp)

        if (charWidth == 0) {
            attachCombiningCodePoint(cp)
            return
        }

        if (pendingWrap) {
            pendingWrap = false
            if (autoWrap) {
                cursorCol = 0
                lineFeed(markWrapped = true)
            }
        }

        if (charWidth == 2 && cursorCol >= cols - 1 && cols >= 2) {
            if (autoWrap) {
                setCell(cursorRow, cursorCol, TerminalCell.blank(currentAttributes))
                cursorCol = 0
                lineFeed(markWrapped = true)
            } else {
                cursorCol = maxOf(0, cols - 2)
            }
        }

        if (insertMode) {
            insertBlanks(charWidth)
        }

        clearWideOverlap(cursorRow, cursorCol)
        if (charWidth == 2 && cursorCol + 1 < cols) {
            clearWideOverlap(cursorRow, cursorCol + 1)
        }

        val cell = TerminalCell(
            codePoint = cp,
            extended = null,
            width = charWidth.toByte(),
            attributes = currentAttributes,
        )
        setCell(cursorRow, cursorCol, cell)
        if (charWidth == 2 && cursorCol + 1 < cols) {
            setCell(cursorRow, cursorCol + 1, TerminalCell.wideSpacer(currentAttributes))
        }

        if (cursorCol + charWidth >= cols) {
            cursorCol = cols - 1
            if (autoWrap) pendingWrap = true
        } else {
            cursorCol += charWidth
        }
    }

    private fun attachCombiningCodePoint(cp: Int) {
        val targetCol = when {
            pendingWrap -> cursorCol
            cursorCol > 0 -> cursorCol - 1
            else -> return
        }
        if (cursorRow !in 0 until rows || targetCol !in 0 until cols) return
        var effectiveCol = targetCol
        var cell = getCell(cursorRow, effectiveCol)
        if (cell.width == 0.toByte() && effectiveCol > 0) {
            effectiveCol -= 1
            cell = getCell(cursorRow, effectiveCol)
        }
        val base = cell.extended ?: cell.displayString
        if (base.codePointCount(0, base.length) < 16) {
            val updated = StringBuilder(base).appendCodePoint(cp).toString()
            setCell(cursorRow, effectiveCol, cell.copy(extended = updated))
        }
    }

    private fun clearWideOverlap(row: Int, col: Int) {
        if (row !in 0 until rows || col !in 0 until cols) return
        val existing = getCell(row, col)
        if (existing.width == 0.toByte() && col > 0) {
            setCell(row, col - 1, TerminalCell.blank(existing.attributes))
        } else if (existing.width == 2.toByte() && col + 1 < cols) {
            setCell(row, col + 1, TerminalCell.blank(existing.attributes))
        }
    }

    private fun mutableActiveGrid(): ArrayList<TerminalLine> =
        if (isAlternateScreenActive) alternateGrid else primaryGrid

    private fun getCell(row: Int, col: Int): TerminalCell = mutableActiveGrid()[row].cells[col]

    private fun setCell(row: Int, col: Int, cell: TerminalCell) {
        mutableActiveGrid()[row].cells[col] = cell
    }

    private fun lineFeed(markWrapped: Boolean = false) {
        pendingWrap = false
        if (cursorRow == scrollBottom) {
            scrollUp(1)
            if (markWrapped) setRowWrapped(scrollBottom, true)
        } else if (cursorRow < rows - 1) {
            cursorRow += 1
            if (markWrapped) setRowWrapped(cursorRow, true)
        }
    }

    private fun setRowWrapped(row: Int, wrapped: Boolean) {
        if (row in 0 until rows) {
            mutableActiveGrid()[row].isWrapped = wrapped
        }
    }

    private fun reverseIndex() {
        pendingWrap = false
        if (cursorRow == scrollTop) {
            scrollDown(1)
        } else if (cursorRow > 0) {
            cursorRow -= 1
        }
    }

    private fun scrollUp(count: Int, topOverride: Int? = null, bottomOverride: Int? = null) {
        val top = (topOverride ?: scrollTop).coerceIn(0, rows - 1)
        val bottom = (bottomOverride ?: scrollBottom).coerceIn(top, rows - 1)
        val regionHeight = bottom - top + 1
        val n = count.coerceIn(0, regionHeight)
        if (n <= 0) return

        val blankCell = TerminalCell.blank(currentAttributes)
        val shouldPushScrollback = !isAlternateScreenActive && top == 0 && bottom == rows - 1
        val grid = mutableActiveGrid()

        if (shouldPushScrollback) {
            for (i in 0 until n) {
                scrollback.append(grid[top + i])
            }
        }
        if (n < regionHeight) {
            for (r in top..(bottom - n)) {
                grid[r] = grid[r + n]
            }
        }
        for (r in (bottom - n + 1)..bottom) {
            grid[r] = TerminalLine(cols, fill = blankCell)
        }
    }

    private fun scrollDown(count: Int, topOverride: Int? = null, bottomOverride: Int? = null) {
        val top = (topOverride ?: scrollTop).coerceIn(0, rows - 1)
        val bottom = (bottomOverride ?: scrollBottom).coerceIn(top, rows - 1)
        val regionHeight = bottom - top + 1
        val n = count.coerceIn(0, regionHeight)
        if (n <= 0) return

        val blankCell = TerminalCell.blank(currentAttributes)
        val grid = mutableActiveGrid()
        if (n < regionHeight) {
            for (r in bottom downTo (top + n)) {
                grid[r] = grid[r - n]
            }
        }
        for (r in top until (top + n)) {
            grid[r] = TerminalLine(cols, fill = blankCell)
        }
    }

    private fun insertBlanks(count: Int) {
        val n = count.coerceIn(0, cols - cursorCol)
        if (n <= 0) return
        val blankCell = TerminalCell.blank(currentAttributes)
        val rowCells = mutableActiveGrid()[cursorRow].cells
        for (c in (cols - 1) downTo (cursorCol + n)) {
            rowCells[c] = rowCells[c - n]
        }
        for (c in cursorCol until (cursorCol + n)) {
            rowCells[c] = blankCell
        }
    }

    private fun deleteChars(count: Int) {
        val n = count.coerceIn(0, cols - cursorCol)
        if (n <= 0) return
        val blankCell = TerminalCell.blank(currentAttributes)
        val rowCells = mutableActiveGrid()[cursorRow].cells
        for (c in cursorCol until (cols - n)) {
            rowCells[c] = rowCells[c + n]
        }
        for (c in (cols - n) until cols) {
            rowCells[c] = blankCell
        }
    }

    private fun eraseDisplay(mode: Int) {
        val blankCell = TerminalCell.blank(currentAttributes)
        when (mode) {
            0 -> {
                eraseLine(0)
                for (r in (cursorRow + 1) until rows) {
                    setBlankRow(r, blankCell)
                }
            }

            1 -> {
                for (r in 0 until cursorRow) {
                    setBlankRow(r, blankCell)
                }
                eraseLine(1)
            }

            2 -> {
                for (r in 0 until rows) {
                    setBlankRow(r, blankCell)
                }
            }

            3 -> {
                if (!isAlternateScreenActive) {
                    scrollback.wipe()
                }
            }
        }
    }

    private fun eraseLine(mode: Int) {
        val blankCell = TerminalCell.blank(currentAttributes)
        when (mode) {
            0 -> {
                for (c in cursorCol until cols) {
                    setCell(cursorRow, c, blankCell)
                }
            }

            1 -> {
                for (c in 0..minOf(cursorCol, cols - 1)) {
                    setCell(cursorRow, c, blankCell)
                }
            }

            2 -> setBlankRow(cursorRow, blankCell)
        }
    }

    private fun setBlankRow(row: Int, fill: TerminalCell) {
        if (row in 0 until rows) {
            mutableActiveGrid()[row] = TerminalLine(cols, fill = fill, isWrapped = false)
        }
    }

    private fun advanceTab() {
        pendingWrap = false
        for (col in (cursorCol + 1) until cols) {
            if (col in tabStops) {
                cursorCol = col
                return
            }
        }
        cursorCol = cols - 1
    }

    private fun resetTabStops() {
        tabStops.clear()
        var col = 8
        while (col < cols) {
            tabStops.add(col)
            col += 8
        }
    }

    private fun currentCursorSnapshot(): TerminalSavedCursor = TerminalSavedCursor(
        row = cursorRow,
        col = cursorCol,
        attributes = currentAttributes,
        originMode = originMode,
        autoWrap = autoWrap,
        useDecSpecialG0 = useDecSpecialG0,
        useDecSpecialG1 = useDecSpecialG1,
        activeCharsetG1 = activeCharsetG1,
    )

    private fun applyCursorSnapshot(saved: TerminalSavedCursor) {
        cursorRow = saved.row.coerceIn(0, rows - 1)
        cursorCol = saved.col.coerceIn(0, cols - 1)
        pendingWrap = false
        currentAttributes = saved.attributes
        originMode = saved.originMode
        autoWrap = saved.autoWrap
        useDecSpecialG0 = saved.useDecSpecialG0
        useDecSpecialG1 = saved.useDecSpecialG1
        activeCharsetG1 = saved.activeCharsetG1
    }

    private fun saveCursor() {
        val snap = currentCursorSnapshot()
        if (isAlternateScreenActive) alternateSavedCursor = snap else primarySavedCursor = snap
    }

    private fun restoreCursor() {
        applyCursorSnapshot(if (isAlternateScreenActive) alternateSavedCursor else primarySavedCursor)
    }

    private fun enterAlternateScreen(saveCursorFirst: Boolean, clearAlternate: Boolean) {
        if (!isAlternateScreenActive) {
            primaryCursorRowBeforeAlt = cursorRow
        }
        if (saveCursorFirst) {
            primaryReturnCursor = currentCursorSnapshot()
        }
        isAlternateScreenActive = true
        if (clearAlternate) {
            alternateGrid = createGrid(cols, rows)
            cursorRow = 0
            cursorCol = 0
            pendingWrap = false
        }
        scrollTop = 0
        scrollBottom = rows - 1
    }

    private fun exitAlternateScreen(restoreSavedCursor: Boolean) {
        if (!isAlternateScreenActive) return
        isAlternateScreenActive = false
        scrollTop = 0
        scrollBottom = rows - 1
        if (restoreSavedCursor) {
            applyCursorSnapshot(primaryReturnCursor)
        } else {
            cursorRow = cursorRow.coerceIn(0, rows - 1)
            cursorCol = cursorCol.coerceIn(0, cols - 1)
            pendingWrap = false
        }
    }

    // ---- CSI Execution ----

    private fun executeCsi(
        finalChar: Char,
        paramsRaw: String,
        isReplay: Boolean,
        events: TerminalFeedEvents,
    ) {
        var working = paramsRaw
        var privatePrefix: Char? = null
        if (working.isNotEmpty() && (working[0] == '?' || working[0] == '>' || working[0] == '<' || working[0] == '=')) {
            privatePrefix = working[0]
            working = working.substring(1)
        }
        var hasIntermediate = false
        while (working.isNotEmpty() && working.last().code in 0x20..0x2F) {
            hasIntermediate = true
            working = working.dropLast(1)
        }

        if (finalChar == 'm' && privatePrefix == null && !hasIntermediate) {
            executeSgr(working)
            return
        }

        val params = parseCsiParams(working)
        fun param(idx: Int, default: Int): Int {
            val v = params.getOrNull(idx) ?: return default
            return if (v > 0) v else default
        }

        fun rawParam(idx: Int, default: Int): Int = params.getOrNull(idx) ?: default

        if (privatePrefix == '?') {
            when (finalChar) {
                'h' -> params.forEach { applyDecPrivateMode(it, enabled = true) }
                'l' -> params.forEach { applyDecPrivateMode(it, enabled = false) }
            }
            return
        }

        if (privatePrefix != null || hasIntermediate) return

        when (finalChar) {
            'A' -> {
                pendingWrap = false
                val topLimit = if (cursorRow >= scrollTop) scrollTop else 0
                cursorRow = clampedSub(cursorRow, param(0, 1), lowerBound = topLimit)
            }

            'B', 'e' -> {
                pendingWrap = false
                val bottomLimit = if (cursorRow <= scrollBottom) scrollBottom else (rows - 1)
                cursorRow = clampedAdd(cursorRow, param(0, 1), upperBound = bottomLimit)
            }

            'C', 'a' -> {
                pendingWrap = false
                cursorCol = clampedAdd(cursorCol, param(0, 1), upperBound = cols - 1)
            }

            'D' -> {
                pendingWrap = false
                cursorCol = clampedSub(cursorCol, param(0, 1), lowerBound = 0)
            }

            'E' -> {
                pendingWrap = false
                cursorRow = clampedAdd(cursorRow, param(0, 1), upperBound = rows - 1)
                cursorCol = 0
            }

            'F' -> {
                pendingWrap = false
                cursorRow = clampedSub(cursorRow, param(0, 1), lowerBound = 0)
                cursorCol = 0
            }

            'G', '`' -> {
                pendingWrap = false
                cursorCol = (param(0, 1) - 1).coerceIn(0, cols - 1)
            }

            'H', 'f' -> {
                pendingWrap = false
                val reqRow = param(0, 1) - 1
                val reqCol = param(1, 1) - 1
                cursorRow = if (originMode) {
                    maxOf(scrollTop, clampedAdd(scrollTop, reqRow, upperBound = scrollBottom))
                } else {
                    reqRow.coerceIn(0, rows - 1)
                }
                cursorCol = reqCol.coerceIn(0, cols - 1)
            }

            'd' -> {
                pendingWrap = false
                val reqRow = param(0, 1) - 1
                cursorRow = if (originMode) {
                    maxOf(scrollTop, clampedAdd(scrollTop, reqRow, upperBound = scrollBottom))
                } else {
                    reqRow.coerceIn(0, rows - 1)
                }
            }

            'J' -> eraseDisplay(rawParam(0, 0))
            'K' -> eraseLine(rawParam(0, 0))
            'X' -> {
                val count = param(0, 1)
                val endCol = clampedAdd(cursorCol, count, upperBound = cols)
                val blankCell = TerminalCell.blank(currentAttributes)
                for (c in cursorCol until endCol) {
                    setCell(cursorRow, c, blankCell)
                }
            }

            '@' -> insertBlanks(param(0, 1))
            'P' -> deleteChars(param(0, 1))
            'L' -> {
                if (cursorRow in scrollTop..scrollBottom) {
                    pendingWrap = false
                    scrollDown(param(0, 1), topOverride = cursorRow, bottomOverride = scrollBottom)
                }
            }

            'M' -> {
                if (cursorRow in scrollTop..scrollBottom) {
                    pendingWrap = false
                    scrollUp(param(0, 1), topOverride = cursorRow, bottomOverride = scrollBottom)
                }
            }

            'S' -> scrollUp(param(0, 1))
            'T' -> scrollDown(param(0, 1))
            'r' -> {
                val top = maxOf(1, param(0, 1)) - 1
                val bottom = minOf(rows, param(1, rows)) - 1
                if (top < bottom) {
                    scrollTop = top
                    scrollBottom = bottom
                    pendingWrap = false
                    cursorRow = if (originMode) scrollTop else 0
                    cursorCol = 0
                }
            }

            's' -> saveCursor()
            'u' -> restoreCursor()
            'g' -> {
                when (rawParam(0, 0)) {
                    0 -> tabStops.remove(cursorCol)
                    3 -> tabStops.clear()
                }
            }

            'h' -> params.forEach { if (it == 4) insertMode = true }
            'l' -> params.forEach { if (it == 4) insertMode = false }
            'n' -> {
                if (!isReplay && rawParam(0, 0) == 6) {
                    val reportedRow = (if (originMode) cursorRow - scrollTop else cursorRow) + 1
                    val reportedCol = cursorCol + 1
                    events.replies.add("\u001B[$reportedRow;${reportedCol}R")
                }
            }
        }
    }

    private fun applyDecPrivateMode(mode: Int, enabled: Boolean) {
        when (mode) {
            1 -> applicationCursorMode = enabled
            6 -> {
                originMode = enabled
                pendingWrap = false
                cursorRow = if (enabled) scrollTop else 0
                cursorCol = 0
            }

            7 -> autoWrap = enabled
            25 -> cursorVisible = enabled
            47 -> if (enabled) enterAlternateScreen(saveCursorFirst = false, clearAlternate = false)
            else exitAlternateScreen(restoreSavedCursor = false)

            1047 -> if (enabled) enterAlternateScreen(saveCursorFirst = false, clearAlternate = true)
            else exitAlternateScreen(restoreSavedCursor = false)

            1048 -> if (enabled) saveCursor() else restoreCursor()
            1049 -> if (enabled) enterAlternateScreen(saveCursorFirst = true, clearAlternate = true)
            else exitAlternateScreen(restoreSavedCursor = true)

            2004 -> bracketedPasteMode = enabled
        }
    }

    // ---- SGR (ANSI-16, xterm-256color, 24-bit Truecolor) ----

    private fun executeSgr(raw: String) {
        if (raw.isEmpty()) {
            currentAttributes = TerminalCellAttributes.DEFAULT
            return
        }

        val tokens = raw.split(';')
        var i = 0
        while (i < tokens.size) {
            val token = tokens[i]
            if (token.contains(':')) {
                applyColonSgrToken(token)
                i += 1
                continue
            }

            val code = parseClampedNonNegativeInt(token)
            when (code) {
                0 -> currentAttributes = TerminalCellAttributes.DEFAULT
                1 -> currentAttributes = currentAttributes.withFlag(TerminalStyleFlags.BOLD)
                2 -> currentAttributes = currentAttributes.withFlag(TerminalStyleFlags.DIM)
                3 -> currentAttributes = currentAttributes.withFlag(TerminalStyleFlags.ITALIC)
                4 -> currentAttributes = currentAttributes.withFlag(TerminalStyleFlags.UNDERLINE)
                7 -> currentAttributes = currentAttributes.withFlag(TerminalStyleFlags.INVERSE)
                8 -> currentAttributes = currentAttributes.withFlag(TerminalStyleFlags.HIDDEN)
                9 -> currentAttributes = currentAttributes.withFlag(TerminalStyleFlags.STRIKETHROUGH)
                21, 22 -> currentAttributes =
                    currentAttributes.withoutFlag(TerminalStyleFlags.BOLD or TerminalStyleFlags.DIM)

                23 -> currentAttributes = currentAttributes.withoutFlag(TerminalStyleFlags.ITALIC)
                24 -> currentAttributes = currentAttributes.withoutFlag(TerminalStyleFlags.UNDERLINE)
                27 -> currentAttributes = currentAttributes.withoutFlag(TerminalStyleFlags.INVERSE)
                28 -> currentAttributes = currentAttributes.withoutFlag(TerminalStyleFlags.HIDDEN)
                29 -> currentAttributes = currentAttributes.withoutFlag(TerminalStyleFlags.STRIKETHROUGH)
                in 30..37 -> currentAttributes =
                    currentAttributes.copy(foreground = TerminalColor.Ansi16(code - 30))

                38 -> {
                    if (i + 1 < tokens.size) {
                        when (parseClampedNonNegativeInt(tokens[i + 1])) {
                            5 -> if (i + 2 < tokens.size) {
                                val idx = parseClampedNonNegativeInt(tokens[i + 2]).coerceIn(0, 255)
                                currentAttributes = currentAttributes.copy(foreground = TerminalColor.Palette256(idx))
                                i += 2
                            }

                            2 -> if (i + 4 < tokens.size) {
                                val r = parseClampedNonNegativeInt(tokens[i + 2]).coerceIn(0, 255)
                                val g = parseClampedNonNegativeInt(tokens[i + 3]).coerceIn(0, 255)
                                val b = parseClampedNonNegativeInt(tokens[i + 4]).coerceIn(0, 255)
                                currentAttributes =
                                    currentAttributes.copy(foreground = TerminalColor.TrueColor(r, g, b))
                                i += 4
                            }
                        }
                    }
                }

                39 -> currentAttributes = currentAttributes.copy(foreground = TerminalColor.DefaultForeground)
                in 40..47 -> currentAttributes =
                    currentAttributes.copy(background = TerminalColor.Ansi16(code - 40))

                48 -> {
                    if (i + 1 < tokens.size) {
                        when (parseClampedNonNegativeInt(tokens[i + 1])) {
                            5 -> if (i + 2 < tokens.size) {
                                val idx = parseClampedNonNegativeInt(tokens[i + 2]).coerceIn(0, 255)
                                currentAttributes = currentAttributes.copy(background = TerminalColor.Palette256(idx))
                                i += 2
                            }

                            2 -> if (i + 4 < tokens.size) {
                                val r = parseClampedNonNegativeInt(tokens[i + 2]).coerceIn(0, 255)
                                val g = parseClampedNonNegativeInt(tokens[i + 3]).coerceIn(0, 255)
                                val b = parseClampedNonNegativeInt(tokens[i + 4]).coerceIn(0, 255)
                                currentAttributes =
                                    currentAttributes.copy(background = TerminalColor.TrueColor(r, g, b))
                                i += 4
                            }
                        }
                    }
                }

                49 -> currentAttributes = currentAttributes.copy(background = TerminalColor.DefaultBackground)
                in 90..97 -> currentAttributes =
                    currentAttributes.copy(foreground = TerminalColor.Ansi16(code - 90 + 8))

                in 100..107 -> currentAttributes =
                    currentAttributes.copy(background = TerminalColor.Ansi16(code - 100 + 8))
            }
            i += 1
        }
    }

    private fun applyColonSgrToken(token: String) {
        val parts = token.split(':')
        val head = parts.firstOrNull()?.takeIf { it.isNotEmpty() } ?: return
        val code = parseClampedNonNegativeInt(head)
        if (code == 4) {
            val style = if (parts.size > 1 && parts[1].isNotEmpty()) parseClampedNonNegativeInt(parts[1]) else 1
            currentAttributes = if (style == 0) {
                currentAttributes.withoutFlag(TerminalStyleFlags.UNDERLINE)
            } else {
                currentAttributes.withFlag(TerminalStyleFlags.UNDERLINE)
            }
            return
        }
        if ((code != 38 && code != 48) || parts.size < 3) return
        val mode = parseClampedNonNegativeInt(parts[1])
        val parsedColor: TerminalColor? = when {
            mode == 5 -> TerminalColor.Palette256(parseClampedNonNegativeInt(parts[2]).coerceIn(0, 255))
            mode == 2 && parts.size >= 6 -> TerminalColor.TrueColor(
                r = parseClampedNonNegativeInt(parts[3]).coerceIn(0, 255),
                g = parseClampedNonNegativeInt(parts[4]).coerceIn(0, 255),
                b = parseClampedNonNegativeInt(parts[5]).coerceIn(0, 255),
            )

            mode == 2 && parts.size >= 5 -> TerminalColor.TrueColor(
                r = parseClampedNonNegativeInt(parts[2]).coerceIn(0, 255),
                g = parseClampedNonNegativeInt(parts[3]).coerceIn(0, 255),
                b = parseClampedNonNegativeInt(parts[4]).coerceIn(0, 255),
            )

            else -> null
        }
        if (parsedColor != null) {
            currentAttributes = if (code == 38) {
                currentAttributes.copy(foreground = parsedColor)
            } else {
                currentAttributes.copy(background = parsedColor)
            }
        }
    }

    // ---- OSC Execution (Window Title & OSC 52 Clipboard) ----

    private fun executeOsc(raw: String, isReplay: Boolean, events: TerminalFeedEvents) {
        val semi = raw.indexOf(';')
        if (semi < 0) return
        val codeStr = raw.substring(0, semi)
        val payload = raw.substring(semi + 1)

        when (codeStr) {
            "0", "2" -> {
                val sanitized = sanitizeWindowTitle(payload)
                if (sanitized != windowTitle) {
                    windowTitle = sanitized
                    events.windowTitle = sanitized
                }
            }

            "52" -> if (!isReplay) {
                val decoded = TerminalOsc52Parser.decodePayload(payload)
                if (decoded != null) {
                    events.osc52ClipboardWrites.add(decoded)
                }
            }
        }
    }

    // ---- Helpers ----

    private fun parseCsiParams(raw: String): List<Int> {
        if (raw.isEmpty()) return emptyList()
        return raw.split(';').map { part ->
            val colon = part.indexOf(':')
            val slice = if (colon >= 0) part.substring(0, colon) else part
            parseClampedNonNegativeInt(slice)
        }
    }

    private fun resizeLine(line: TerminalLine, newCols: Int): TerminalLine {
        if (line.cells.size == newCols) return line
        val next = Array(newCols) { col ->
            if (col < line.cells.size) line.cells[col] else TerminalCell.BLANK
        }
        if (newCols < line.cells.size && next.isNotEmpty() && next[newCols - 1].width == 2.toByte()) {
            next[newCols - 1] = TerminalCell.blank(next[newCols - 1].attributes)
        }
        return TerminalLine(next, isWrapped = line.isWrapped)
    }

    companion object {
        const val DEFAULT_COLS: Int = 80
        const val DEFAULT_ROWS: Int = 24
        const val MAX_OSC_BUFFER_SCALARS: Int = 256 * 1024
        const val MAX_CSI_PARAM_SCALARS: Int = 512
        const val MAX_CSI_PARAM_VALUE: Int = 65_535

        private fun createGrid(
            cols: Int,
            rows: Int,
            fill: TerminalCell = TerminalCell.BLANK,
        ): ArrayList<TerminalLine> = ArrayList<TerminalLine>(rows).apply {
            repeat(rows) { add(TerminalLine(cols, fill = fill)) }
        }

        private fun sanitizeWindowTitle(raw: String): String {
            val sb = StringBuilder(minOf(raw.length, 80))
            var scalarCount = 0
            var i = 0
            while (i < raw.length && scalarCount < 80) {
                val cp = raw.codePointAt(i)
                i += Character.charCount(cp)
                if (cp < 0x20 || cp == 0x7F) continue
                sb.appendCodePoint(cp)
                scalarCount += 1
            }
            return sb.toString().trim()
        }

        /**
         * Parses an unsigned ASCII decimal integer, saturating at [maxValue] (default 65,535)
         * so arbitrarily large CSI parameters can never overflow or wrap negative.
         */
        fun parseClampedNonNegativeInt(
            raw: CharSequence,
            maxValue: Int = MAX_CSI_PARAM_VALUE,
        ): Int {
            if (raw.isEmpty()) return 0
            var acc = 0
            for (i in 0 until raw.length) {
                val ch = raw[i]
                if (ch !in '0'..'9') return 0
                if (acc >= maxValue) continue
                val digit = ch.code - '0'.code
                if (acc > (maxValue - digit) / 10) {
                    acc = maxValue
                } else {
                    acc = acc * 10 + digit
                }
            }
            return acc
        }

        private fun clampedAdd(base: Int, delta: Int, upperBound: Int): Int {
            if (delta <= 0) return minOf(base, upperBound)
            val sum = base.toLong() + delta.toLong()
            return if (sum >= upperBound.toLong()) upperBound else sum.toInt()
        }

        private fun clampedSub(base: Int, delta: Int, lowerBound: Int): Int {
            if (delta <= 0) return maxOf(base, lowerBound)
            val diff = base.toLong() - delta.toLong()
            return if (diff <= lowerBound.toLong()) lowerBound else diff.toInt()
        }

        /** Fast East Asian Wide / combining character width classifier. */
        fun displayWidth(cp: Int): Int {
            if (cp in 0x20 until 0x7F) return 1
            if (cp < 0x20 || cp in 0x7F until 0xA0) return 0

            if (cp in 0x0300..0x036F ||
                cp in 0x1AB0..0x1AFF ||
                cp in 0x1DC0..0x1DFF ||
                cp in 0x200B..0x200F ||
                cp in 0x20D0..0x20FF ||
                cp in 0xFE00..0xFE0F ||
                cp in 0xFE20..0xFE2F ||
                cp in 0xE0100..0xE01EF
            ) {
                return 0
            }

            if (cp in 0x1100..0x115F ||
                cp in 0x2329..0x232A ||
                cp in 0x2E80..0x303E ||
                cp in 0x3040..0x33FF ||
                cp in 0x3400..0x4DBF ||
                cp in 0x4E00..0xA4CF ||
                cp in 0xAC00..0xD7A3 ||
                cp in 0xF900..0xFAFF ||
                cp in 0xFE10..0xFE19 ||
                cp in 0xFE30..0xFE6F ||
                cp in 0xFF01..0xFF60 ||
                cp in 0xFFE0..0xFFE6 ||
                cp in 0x1F300..0x1F64F ||
                cp in 0x1F680..0x1F6FF ||
                cp in 0x1F900..0x1FAFF ||
                cp in 0x20000..0x3FFFD
            ) {
                return 2
            }

            return 1
        }
    }
}
