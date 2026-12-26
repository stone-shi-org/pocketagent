import XCTest
@testable import PocketAgentCore

final class TerminalMacroStoreTests: XCTestCase {
    @MainActor
    func testDefaultsCRUDReorderPersistenceAndVersionedSnapshots() throws {
        let persistence = InMemoryTerminalMacroPersistence()
        var clock: Int64 = 100
        let store = TerminalMacroStore(persistence: persistence, nowProvider: {
            clock += 10
            return clock
        })

        // Verify deterministic defaults (`git status`, `git diff`, `tmux ls`, `Ctrl+B [`, `Ctrl+C`).
        XCTAssertEqual(store.macros.map(\.label), ["git status", "git diff", "tmux ls", "Ctrl+B [", "Ctrl+C"])
        XCTAssertEqual(store.macros[0].id, "default.git-status")
        XCTAssertEqual(store.macros[0].effectiveSequence, "git status\r")
        XCTAssertEqual(store.macros[3].effectiveSequence, "\u{02}[")
        XCTAssertEqual(store.macros[4].effectiveSequence, "\u{03}")
        XCTAssertEqual(store.macros[0].nativeKeyPayload.source, "macro")

        // Add custom macro.
        let added = try store.add(label: "  pnpm test  ", sequence: "pnpm test", sendEnter: true)
        XCTAssertEqual(added.label, "pnpm test")
        XCTAssertEqual(added.effectiveSequence, "pnpm test\r")
        XCTAssertEqual(store.macros.count, 6)

        // Update macro.
        let updated = try store.update(
            id: added.id,
            label: "vitest",
            sequence: "pnpm exec vitest run",
            sendEnter: false
        )
        XCTAssertEqual(updated.label, "vitest")
        XCTAssertEqual(updated.effectiveSequence, "pnpm exec vitest run")

        // Reorder (move last macro to index 0).
        store.move(fromOffsets: IndexSet(integer: 5), toOffset: 0)
        XCTAssertEqual(store.macros.first?.id, added.id)

        // Reload from persistence retains order, IDs, and schemaVersion.
        let reloaded = TerminalMacroStore(persistence: persistence)
        XCTAssertEqual(reloaded.macros.map(\.id), store.macros.map(\.id))
        let snapshot = reloaded.exportSnapshot()
        XCTAssertEqual(snapshot.schemaVersion, TerminalMacroLimits.schemaVersion)

        // Delete macro.
        reloaded.delete(id: added.id)
        XCTAssertEqual(reloaded.macros.count, 5)
        XCTAssertFalse(reloaded.macros.contains(where: { $0.id == added.id }))

        // Versioned snapshot import rejects unsupported schema versions.
        let badSnapshot = TerminalMacroCatalogSnapshot(schemaVersion: 99, updatedAtEpochMs: 1, macros: [])
        XCTAssertThrowsError(try reloaded.importSnapshot(badSnapshot)) { error in
            XCTAssertEqual(error as? TerminalMacroValidationError, .unsupportedSchemaVersion(99))
        }

        // Reset restores defaults.
        reloaded.delete(atOffsets: IndexSet([0, 1]))
        XCTAssertEqual(reloaded.macros.count, 3)
        reloaded.resetToDefaults()
        XCTAssertEqual(reloaded.macros.count, 5)
        XCTAssertEqual(reloaded.macros[0].id, "default.git-status")
    }

    @MainActor
    func testValidationRejectsEmptyOversizedSecretsAndOverCap() throws {
        let store = TerminalMacroStore(persistence: InMemoryTerminalMacroPersistence())

        XCTAssertThrowsError(try store.add(label: "   ", sequence: "ls", sendEnter: true)) { err in
            XCTAssertEqual(err as? TerminalMacroValidationError, .emptyLabel)
        }
        XCTAssertThrowsError(try store.add(label: String(repeating: "a", count: 41), sequence: "ls")) { err in
            XCTAssertEqual(err as? TerminalMacroValidationError, .labelTooLong)
        }
        XCTAssertThrowsError(try store.add(label: "empty", sequence: "")) { err in
            XCTAssertEqual(err as? TerminalMacroValidationError, .emptySequence)
        }
        XCTAssertThrowsError(try store.add(label: "huge", sequence: String(repeating: "x", count: 513))) { err in
            XCTAssertEqual(err as? TerminalMacroValidationError, .sequenceTooLong)
        }

        // Secret-like commands must never be stored in TerminalMacroStore.
        let secretSequences = [
            "export POCKETAGENT_AUTH_TOKEN=supersecret123456",
            "curl -H 'Authorization: Bearer my-secret-token' https://example.com",
            "echo pah_1234567890abcdef",
            "echo pam_1234567890abcdef",
            "export OPENAI_API_KEY=sk-1234567890abcdefghij",
            "-----BEGIN PRIVATE KEY-----",
            "mysql -u root password=secret",
        ]
        for secret in secretSequences {
            XCTAssertThrowsError(
                try store.add(label: "bad", sequence: secret, sendEnter: true),
                "Expected rejection for secret-like sequence: \(secret)"
            ) { err in
                XCTAssertEqual(err as? TerminalMacroValidationError, .secretLikeContent)
            }
        }

        // Cap at maxMacros (32).
        while store.macros.count < TerminalMacroLimits.maxMacros {
            _ = try store.add(label: "m\(store.macros.count)", sequence: "echo \(store.macros.count)")
        }
        XCTAssertThrowsError(try store.add(label: "overflow", sequence: "echo x")) { err in
            XCTAssertEqual(err as? TerminalMacroValidationError, .maxMacrosReached)
        }
    }

    func testEscapeNotationCodecRoundTrip() {
        XCTAssertEqual(TerminalMacroValidator.decodeEscapeNotation("\\x02["), "\u{02}[")
        XCTAssertEqual(TerminalMacroValidator.decodeEscapeNotation("\\x03"), "\u{03}")
        XCTAssertEqual(TerminalMacroValidator.decodeEscapeNotation("\\x1b[A"), "\u{1B}[A")
        XCTAssertEqual(TerminalMacroValidator.decodeEscapeNotation("cmd\\targ\\r"), "cmd\targ\r")
        XCTAssertEqual(TerminalMacroValidator.formatEscapeNotation("\u{02}["), "\\x02[")
        XCTAssertEqual(TerminalMacroValidator.formatEscapeNotation("\u{03}"), "\\x03")
        XCTAssertEqual(TerminalMacroValidator.formatEscapeNotation("\u{1B}"), "\\x1b")
    }

    func testTrackpadDeltaQuantizationArrowsAndTmuxScroll() {
        var quantizer = TerminalTrackpadQuantizer(arrowStepPt: 20, scrollStepPt: 30, maxStepsPerUpdate: 4)

        // Inactive quantizer emits nothing.
        XCTAssertEqual(quantizer.update(deltaX: 50, deltaY: 0), [])

        // Arrows mode: accumulates sub-threshold deltas and emits discrete VT100 arrow steps.
        quantizer.begin(mode: .arrows)
        XCTAssertEqual(quantizer.update(deltaX: 10, deltaY: 0), [])
        let rightSteps = quantizer.update(deltaX: 12, deltaY: 0)
        XCTAssertEqual(rightSteps, [.right])
        XCTAssertEqual(rightSteps[0].sequence, "\u{1B}[C")
        XCTAssertEqual(rightSteps[0].nativeKeyPayload.source, "trackpad")

        // Left / Up / Down sequences.
        let leftSteps = quantizer.update(deltaX: -44, deltaY: 0)
        XCTAssertEqual(leftSteps, [.left, .left])
        XCTAssertEqual(leftSteps[0].sequence, "\u{1B}[D")

        let upSteps = quantizer.update(deltaX: 0, deltaY: -22)
        XCTAssertEqual(upSteps, [.up])
        XCTAssertEqual(upSteps[0].sequence, "\u{1B}[A")

        let downSteps = quantizer.update(deltaX: 0, deltaY: 45)
        XCTAssertEqual(downSteps, [.down, .down])
        XCTAssertEqual(downSteps[0].sequence, "\u{1B}[B")

        // Bounded per-update cap prevents flooding PTY on sudden jumps.
        let capped = quantizer.update(deltaX: 5000, deltaY: 0)
        XCTAssertEqual(capped.count, 4)

        // Non-finite values are ignored safely.
        XCTAssertEqual(quantizer.update(deltaX: .nan, deltaY: .infinity), [])

        // Tmux scroll mode: vertical deltas emit PageUp/PageDown steps; horizontal drift ignored.
        quantizer.setMode(.tmuxScroll)
        XCTAssertEqual(quantizer.update(deltaX: 100, deltaY: 10), [])
        let scrollUp = quantizer.update(deltaX: 0, deltaY: 25)
        XCTAssertEqual(scrollUp, [.scrollUp])
        XCTAssertEqual(scrollUp[0].sequence, "\u{1B}[5~")

        let scrollDown = quantizer.update(deltaX: 0, deltaY: -65)
        XCTAssertEqual(scrollDown, [.scrollDown, .scrollDown])
        XCTAssertEqual(scrollDown[0].sequence, "\u{1B}[6~")

        quantizer.end()
        XCTAssertFalse(quantizer.isActive)
        XCTAssertEqual(quantizer.update(deltaX: 100, deltaY: 100), [])
    }
}
