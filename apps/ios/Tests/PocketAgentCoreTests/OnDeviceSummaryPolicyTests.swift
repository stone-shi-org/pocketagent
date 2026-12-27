import Foundation
import Testing
@testable import PocketAgentCore

@Suite("OnDeviceSummaryPolicy Lock Gating & Degradation (PA-397)")
struct OnDeviceSummaryPolicyTests {
    @Test("Default-OFF opt-in preference store refuses enabling while App Lock is active")
    func defaultOffAndLockGatedPreference() {
        let suiteName = "com.shifamily.pocketagent.tests.summary.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let prefs = OnDeviceSummaryPreferenceStore(defaults: defaults)
        #expect(prefs.isEnabled == false)

        // Enabling while locked MUST fail and leave preference OFF.
        #expect(prefs.setEnabled(true, isLocked: true) == false)
        #expect(prefs.isEnabled == false)

        // Enabling while unlocked persists only the boolean preference.
        #expect(prefs.setEnabled(true, isLocked: false) == true)
        #expect(prefs.isEnabled == true)

        // Disabling while locked is also refused.
        #expect(prefs.setEnabled(false, isLocked: true) == false)
        #expect(prefs.isEnabled == true)

        #expect(prefs.setEnabled(false, isLocked: false) == true)
        #expect(prefs.isEnabled == false)
    }

    @Test("Enforces fail-closed App Lock gating before toggle, availability, and input checks")
    func lockGatingTakesPrecedence() {
        let sample = "Error: Swift compilation failed at RootShellView.swift:421 with type mismatch."

        // Locked always denies with `.deniedAppLocked` even when enabled & available.
        #expect(
            OnDeviceSummaryPolicy.evaluate(
                isEnabled: true,
                isLocked: true,
                availability: .available,
                inputText: sample
            ) == .deniedAppLocked
        )
        #expect(
            OnDeviceSummaryPolicy.shouldShowSummarizeAction(
                isEnabled: true,
                isLocked: true,
                availability: .available
            ) == false
        )

        // Toggle OFF denies even when unlocked & available.
        #expect(
            OnDeviceSummaryPolicy.evaluate(
                isEnabled: false,
                isLocked: false,
                availability: .available,
                inputText: sample
            ) == .deniedToggleOff
        )

        // Unavailable model (older OS or simulator) degrades cleanly to hidden/denied.
        for unavailable in [
            OnDeviceSummaryAvailability.unsupportedOS,
            .frameworkUnavailable,
            .modelUnavailable(reason: "deviceNotEligible"),
        ] {
            #expect(OnDeviceSummaryPolicy.shouldShowSettingsToggle(availability: unavailable) == false)
            #expect(
                OnDeviceSummaryPolicy.shouldShowSummarizeAction(
                    isEnabled: true,
                    isLocked: false,
                    availability: unavailable
                ) == false
            )
            #expect(
                OnDeviceSummaryPolicy.evaluate(
                    isEnabled: true,
                    isLocked: false,
                    availability: unavailable,
                    inputText: sample
                ) == .deniedModelUnavailable
            )
        }

        // Short/empty input denied.
        #expect(
            OnDeviceSummaryPolicy.evaluate(
                isEnabled: true,
                isLocked: false,
                availability: .available,
                inputText: "hi"
            ) == .deniedEmptyInput
        )

        // Unlocked + opted-in + available + sufficient input -> allowed.
        #expect(OnDeviceSummaryPolicy.shouldShowSettingsToggle(availability: .available) == true)
        #expect(
            OnDeviceSummaryPolicy.shouldShowSummarizeAction(
                isEnabled: true,
                isLocked: false,
                availability: .available
            ) == true
        )
        #expect(
            OnDeviceSummaryPolicy.evaluate(
                isEnabled: true,
                isLocked: false,
                availability: .available,
                inputText: sample
            ) == .allowed
        )
    }

    @Test("Strips ANSI escape sequences and preserves trailing error traces for long terminal logs")
    func stripsANSIAndPreservesErrorTail() {
        let ansiLog = "\u{1B}[31mERROR:\u{1B}[0m Build failed\u{1B}]0;title\u{07}\n" +
            String(repeating: "noise line\n", count: 500) +
            "FATAL: RootCauseException at line 999"

        let stripped = OnDeviceSummaryPolicy.stripANSIEscapes(ansiLog)
        #expect(!stripped.contains("\u{1B}"))
        #expect(stripped.contains("ERROR: Build failed"))

        let prepared = OnDeviceSummaryPolicy.prepareInput(
            ansiLog,
            kind: .terminalErrorLog,
            maxChars: 300
        )
        #expect(prepared.wasTruncated == true)
        #expect(prepared.sanitizedText.count <= 310)
        #expect(prepared.sanitizedText.contains("FATAL: RootCauseException at line 999"))
    }

    @Test("Formats multi-file GitDiffDocument cleanly for bounded on-device summarization")
    func formatsGitDiffDocumentForSummary() {
        let rawDiff = """
        diff --git a/Sources/A.swift b/Sources/A.swift
        index 1111111..2222222 100644
        --- a/Sources/A.swift
        +++ b/Sources/A.swift
        @@ -1,3 +1,4 @@
         let x = 1
        -let y = 2
        +let y = 3
        +let z = 4
        diff --git a/Sources/B.swift b/Sources/B.swift
        new file mode 100644
        --- /dev/null
        +++ b/Sources/B.swift
        @@ -0,0 +1,2 @@
        +struct Helper {}
        +let ready = true
        """
        let doc = GitDiffParser.parse(rawDiff)
        let formatted = OnDeviceSummaryPolicy.formatGitDiffForSummary(document: doc)
        #expect(formatted.contains("Files changed: 2"))
        #expect(formatted.contains("Sources/A.swift"))
        #expect(formatted.contains("Sources/B.swift"))
        #expect(formatted.contains("+let z = 4"))
    }
}
