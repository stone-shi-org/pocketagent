import DesktopHelperCore
import Foundation
#if canImport(Darwin)
import Darwin
#endif

/// Entry point for the PocketAgent macOS Desktop Helper (PA-279).
/// Named `EntryPoint.swift` (not `main.swift`) so Swift accepts `@main`.
///
/// Transport: MCP JSON-RPC 2.0 NDJSON over stdin/stdout.
/// stdout carries ONLY JSON-RPC 2.0 lines; stderr carries minimal lifecycle /
/// error-code diagnostics (never frames, typed text, or element values).
@main
struct PocketAgentDesktopHelperMain {
    static func main() async {
        // Ensure unbuffered stdout so every JSON-RPC response flushes
        // immediately across the parent server's anonymous pipe.
        setbuf(stdout, nil)

        #if os(macOS)
        let probe = MacSessionProbe()
        let capture = ScreenCaptureController(sessionState: probe)
        let windows = WindowController(sessionState: probe)
        let accessibility = AccessibilityController(sessionState: probe, windows: windows)
        let input = InputController(sessionState: probe, accessibility: accessibility)

        let logStderr: (String) -> Void = { message in
            if let data = "\(message)\n".data(using: .utf8) {
                FileHandle.standardError.write(data)
            }
        }

        // Startup TCC & session preflight (non-prompting; never requests/grants).
        let startupHealth = StateClassifier.buildHealth(snapshot: probe.snapshot())
        logStderr(
            "[desktop-helper] started platform=darwin state=\(startupHealth.state) " +
            "screenRecording=\(startupHealth.screenRecordingGranted) " +
            "accessibility=\(startupHealth.accessibilityGranted)"
        )

        let dispatcher = McpToolDispatcher(
            sessionState: probe,
            capture: capture,
            windows: windows,
            input: input,
            accessibility: accessibility,
            logStderr: logStderr
        )

        while let line = readLine(strippingNewline: true) {
            if let response = await dispatcher.handleLine(line) {
                if let data = "\(response)\n".data(using: .utf8) {
                    FileHandle.standardOutput.write(data)
                }
            }
        }

        logStderr("[desktop-helper] stdin closed, exiting cleanly")
        #else
        if let data = "[desktop-helper] macOS desktop helper requires macOS.\n".data(using: .utf8) {
            FileHandle.standardError.write(data)
        }
        exit(1)
        #endif
    }
}
