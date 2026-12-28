#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS searchable CI Build Log Viewer sheet (`PA-421`, mirrors iOS `PA-395`
/// `NativeCiLogView`).
///
/// Features:
/// - Bounded, sanitized CI build log tail from `GET [/h/<hostId>]/api/ci/agent-builds/:id/logs`.
/// - Live search filter + **Jump to Error** button cycling through detected failure lines.
/// - **Copy Excerpt** button (copies error neighborhood or highlighted line ±8 lines).
/// - 1-click **Send Failure to Agent** (`POST [/h/<hostId>]/api/ci/agent-builds/:id/send-failure`),
///   strictly invoked on explicit human click (`explicitUserAction: true`) — NEVER auto-sent.
/// - Strictly memory-only: clears immediately on dismiss, App Lock, logout, server switch,
///   or server deletion.
public struct MacNativeCiLogView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var logStore: NativeCiLogStore
    @ObservedObject private var summaryManager = MacOnDeviceSummaryManager.shared

    public let profile: ServerProfile?
    public let request: CiLogViewerRequest
    public let onOpenRoute: (String) -> Void
    public let onFailureSent: (String, String?) -> Void
    public let onDismiss: () -> Void

    @State private var highlightedLineNumber: Int?
    @State private var scrollTargetLine: Int?
    @State private var wrapLines = false
    @State private var copiedFeedback: String?
    @State private var feedbackTask: Task<Void, Never>?
    @State private var showOnDeviceSummary = false

    private let consoleBg = Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0)
    private let consoleGutterBg = Color(red: 0x11 / 255.0, green: 0x15 / 255.0, blue: 0x1D / 255.0)
    private let consoleText = Color(red: 0xE6 / 255.0, green: 0xEC / 255.0, blue: 0xF5 / 255.0)

    public init(
        appState: MacAppState,
        logStore: NativeCiLogStore,
        profile: ServerProfile?,
        request: CiLogViewerRequest,
        onOpenRoute: @escaping (String) -> Void,
        onFailureSent: @escaping (String, String?) -> Void = { _, _ in },
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.logStore = logStore
        self.profile = profile
        self.request = request
        self.onOpenRoute = onOpenRoute
        self.onFailureSent = onFailureSent
        self.onDismiss = onDismiss
    }

    private var effectiveState: OpsCiBuildState {
        logStore.response?.state ?? request.state
    }

    private var effectiveBuildKey: String {
        logStore.response?.buildKey ?? request.buildKey ?? request.repoName
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked {
                lockedPlaceholder
            } else {
                actionToolbarBar
                Divider()

                if let copiedFeedback {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(.green)
                        Text(copiedFeedback)
                            .font(.caption.weight(.medium))
                        Spacer()
                        Button {
                            self.copiedFeedback = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(Color.green.opacity(0.12))
                    .accessibilityIdentifier("macCiLog.feedbackBanner")
                    Divider()
                }

                logBodyView
            }
        }
        .frame(minWidth: 820, idealWidth: 1020, minHeight: 500, idealHeight: 660)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macCiLog.sheet")
        .task(id: "\(profile?.id.uuidString ?? "none"):\(request.id)") {
            guard !appState.isLocked,
                  AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appState.isLocked) else {
                cleanupAndDismiss()
                return
            }
            resetLocalState()
            await logStore.load(profile: profile, request: request)
            if let firstErr = logStore.errorLineNumbers.first {
                highlightedLineNumber = firstErr
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                cleanupAndDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            resetLocalState()
            logStore.clearAll()
            if appState.isLocked {
                onDismiss()
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            resetLocalState()
            logStore.clearAll()
        }
        .onChange(of: profile?.id) { _, _ in
            resetLocalState()
            logStore.clearAll()
        }
        .onDisappear {
            resetLocalState()
            logStore.clearAll()
        }
        .sheet(isPresented: $showOnDeviceSummary, onDismiss: {
            summaryManager.clearAll()
        }) {
            MacOnDeviceSummarySheet(appState: appState, manager: summaryManager) {
                showOnDeviceSummary = false
                summaryManager.clearAll()
            }
        }
    }

    // MARK: - Header & Action Bar

    private var headerBar: some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    Text(effectiveState.displayLabel)
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(stateColor(effectiveState).opacity(0.16), in: Capsule())
                        .foregroundStyle(stateColor(effectiveState))

                    Text(effectiveBuildKey)
                        .font(.headline.monospaced())
                        .lineLimit(1)

                    if let profile,
                       let badge = HostColorTagResolver.resolveBadge(
                           for: profile,
                           hostID: request.hostID,
                           hostLabel: request.hostLabel
                       ) {
                        MacHostColorBadgePill(badge: badge, compact: true)
                    } else if let hostLabel = request.hostLabel, !hostLabel.isEmpty {
                        Text(hostLabel)
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color(nsColor: .windowBackgroundColor), in: Capsule())
                            .foregroundStyle(.secondary)
                    }
                }

                HStack(spacing: 6) {
                    Text("\(request.repoName) · \(request.branch)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)

                    if let res = logStore.response {
                        Text("· \(res.lineCount) L")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.secondary)
                        if res.truncated {
                            Label("Tail capped", systemImage: "scissors")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.orange)
                        }
                    }

                    if let jobs = logStore.response?.jobs, !jobs.isEmpty {
                        Text("· Jobs: \(jobs.joined(separator: ", "))")
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
            }

            Spacer(minLength: 8)

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    await logStore.load(profile: profile, request: request)
                    if let firstErr = logStore.errorLineNumbers.first {
                        highlightedLineNumber = firstErr
                    }
                }
            } label: {
                if logStore.isLoading {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked || logStore.isLoading)
            .help("Reload CI build logs")
            .accessibilityLabel("Reload build logs")
            .accessibilityIdentifier("macCiLog.refreshButton")

            Button("Done") {
                cleanupAndDismiss()
            }
            .keyboardShortcut(.escape, modifiers: [])
            .controlSize(.regular)
            .accessibilityIdentifier("macCiLog.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private var actionToolbarBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("Search build log output…", text: $logStore.searchQuery)
                    .textFieldStyle(.plain)
                    .font(.caption)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macCiLog.searchField")
                if !logStore.searchQuery.isEmpty {
                    Button {
                        logStore.searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(minWidth: 180, maxWidth: 280)
            .background(Color(nsColor: .textBackgroundColor))
            .overlay(
                RoundedRectangle(cornerRadius: 6)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
            )

            if !logStore.errorLineNumbers.isEmpty {
                Button {
                    guard !appState.isLocked else { return }
                    let hadFilter = !logStore.searchQuery.isEmpty
                    logStore.searchQuery = ""
                    if let lineNo = logStore.jumpToNextError() {
                        highlightedLineNumber = lineNo
                        if hadFilter {
                            DispatchQueue.main.async {
                                scrollTargetLine = lineNo
                            }
                        } else {
                            scrollTargetLine = lineNo
                        }
                    }
                } label: {
                    Label(
                        "Jump to Error (\(logStore.errorLineNumbers.count))",
                        systemImage: "exclamationmark.octagon.fill"
                    )
                    .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(.red)
                .controlSize(.small)
                .accessibilityIdentifier("macCiLog.jumpToErrorChip")
            }

            Button {
                wrapLines.toggle()
            } label: {
                Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right.text.vertical")
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .help(wrapLines ? "Disable line wrap" : "Wrap long lines")
            .accessibilityLabel(wrapLines ? "Disable line wrap" : "Wrap long lines")

            Spacer(minLength: 4)

            if summaryManager.shouldShowAction(isLocked: appState.isLocked),
               let output = logStore.response?.logs,
               output.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars {
                Button {
                    guard AppLockPolicy.allowsOnDeviceSummary(isLocked: appState.isLocked) else { return }
                    if summaryManager.summarize(
                        rawText: output,
                        kind: .terminalErrorLog,
                        sourceTitle: effectiveBuildKey,
                        isLocked: appState.isLocked
                    ) {
                        showOnDeviceSummary = true
                    }
                } label: {
                    Label("Summarize", systemImage: "sparkles")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Summarize CI build log strictly on-device (Apple Intelligence)")
                .accessibilityIdentifier("macCiLog.summarizeButton")
            }

            Button {
                copyExcerpt(aroundLine: highlightedLineNumber)
            } label: {
                Label("Copy Excerpt", systemImage: "doc.on.doc")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked || logStore.lines.isEmpty)
            .accessibilityIdentifier("macCiLog.copyExcerptButton")

            if effectiveState == .failed {
                sendFailureButton
            }

            Button {
                guard !appState.isLocked else { return }
                let route = request.chatRoute
                cleanupAndDismiss()
                onOpenRoute(route)
            } label: {
                Label("Open Chat", systemImage: "bubble.left.and.bubble.right")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macCiLog.openChatButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    @ViewBuilder
    private var sendFailureButton: some View {
        switch logStore.sendState {
        case .idle:
            Button {
                triggerSendFailure()
            } label: {
                Label("Send Failure to Agent", systemImage: "paperplane.fill")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .disabled(appState.isLocked || !AppLockPolicy.allowsOpsMutation(isLocked: appState.isLocked))
            .help("Explicitly send the bounded CI failure log to the linked agent (never auto-sent)")
            .accessibilityIdentifier("macCiLog.sendFailureButton")

        case .sending:
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Sending…")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

        case .sent(let delivery, let targetRoute):
            Button {
                guard !appState.isLocked else { return }
                cleanupAndDismiss()
                onOpenRoute(targetRoute)
            } label: {
                Label(
                    delivery == "queued" ? "Queued · Open" : "Sent · Open",
                    systemImage: "checkmark.circle.fill"
                )
                .font(.caption.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .tint(.green)
            .controlSize(.small)
            .accessibilityIdentifier("macCiLog.sentOpenButton")

        case .failed(let message):
            Button {
                triggerSendFailure()
            } label: {
                Label("Retry Send", systemImage: "arrow.clockwise")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .tint(.red)
            .controlSize(.small)
            .help(message)
            .accessibilityIdentifier("macCiLog.retrySendButton")
        }
    }

    // MARK: - Log Stream Body

    @ViewBuilder
    private var logBodyView: some View {
        if logStore.isLoading && logStore.lines.isEmpty {
            VStack(spacing: 10) {
                ProgressView()
                Text("Fetching bounded CI build logs…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let error = logStore.errorMessage {
            VStack(spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.title2)
                    .foregroundStyle(.orange)
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityIdentifier("macCiLog.errorState")
        } else if logStore.filteredLines.isEmpty {
            VStack(spacing: 8) {
                Image(systemName: logStore.searchQuery.isEmpty ? "doc.text" : "magnifyingglass")
                    .font(.title2)
                    .foregroundStyle(.secondary)
                Text(logStore.searchQuery.isEmpty
                     ? "No log output was returned for this build."
                     : "No log lines matching \"\(logStore.searchQuery)\".")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            let visibleLines = logStore.filteredLines
            let gutterWidth = CGFloat(max(3, String(logStore.lines.count).count) * 8 + 16)

            ScrollViewReader { proxy in
                GeometryReader { geo in
                    ScrollView(.vertical) {
                        if wrapLines {
                            logLinesStack(visibleLines, gutterWidth: gutterWidth, wrap: true)
                                .frame(minWidth: geo.size.width, alignment: .leading)
                        } else {
                            ScrollView(.horizontal, showsIndicators: true) {
                                logLinesStack(visibleLines, gutterWidth: gutterWidth, wrap: false)
                                    .frame(minWidth: geo.size.width, alignment: .leading)
                            }
                        }
                    }
                    .background(consoleBg)
                }
                .onChange(of: scrollTargetLine) { _, target in
                    guard let target else { return }
                    withAnimation(.easeInOut(duration: 0.18)) {
                        proxy.scrollTo(target, anchor: .center)
                    }
                }
            }
        }
    }

    private func logLinesStack(_ visibleLines: [CiLogLine], gutterWidth: CGFloat, wrap: Bool) -> some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(visibleLines) { line in
                logLineRow(line, gutterWidth: gutterWidth, wrap: wrap)
                    .id(line.lineNumber)
            }
        }
        .padding(.vertical, 6)
    }

    private func logLineRow(_ line: CiLogLine, gutterWidth: CGFloat, wrap: Bool) -> some View {
        let isHighlighted = highlightedLineNumber == line.lineNumber
        return HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text("\(line.lineNumber)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(gutterColor(for: line.severity, highlighted: isHighlighted))
                .frame(width: gutterWidth, alignment: .trailing)
                .padding(.trailing, 8)
                .padding(.vertical, 2)
                .background(isHighlighted ? Color.red.opacity(0.45) : consoleGutterBg)

            Text(line.text.isEmpty ? " " : line.text)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(textColor(for: line.severity))
                .fixedSize(horizontal: !wrap, vertical: wrap)
                .padding(.horizontal, 10)
                .padding(.vertical, 2)

            if !wrap {
                Spacer(minLength: 16)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(rowBackground(for: line.severity, highlighted: isHighlighted))
        .contentShape(Rectangle())
        .onTapGesture {
            guard !appState.isLocked else { return }
            highlightedLineNumber = line.lineNumber
        }
        .contextMenu {
            Button {
                guard !appState.isLocked else { return }
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(line.text, forType: .string)
                showFeedback("Copied line \(line.lineNumber).")
            } label: {
                Label("Copy Line", systemImage: "doc.on.doc")
            }
            Button {
                copyExcerpt(aroundLine: line.lineNumber)
            } label: {
                Label("Copy Excerpt Around Line \(line.lineNumber)", systemImage: "text.quote")
            }
        }
        .accessibilityIdentifier("macCiLog.line.\(line.lineNumber)")
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to inspect CI build logs.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Helpers

    private func triggerSendFailure() {
        guard !appState.isLocked,
              AppLockPolicy.allowsOpsMutation(isLocked: appState.isLocked) else {
            return
        }
        Task { @MainActor in
            if let outcome = await logStore.sendFailureToAgent(
                profile: profile,
                request: request,
                explicitUserAction: true
            ) {
                onFailureSent(outcome.watchId, request.hostID)
                showFeedback(
                    outcome.delivery == "queued"
                        ? "Failure log queued for agent."
                        : "Sent failure log to agent."
                )
            } else if case .failed(let msg) = logStore.sendState {
                showFeedback(msg)
            }
        }
    }

    private func copyExcerpt(aroundLine: Int?) {
        guard !appState.isLocked else { return }
        let excerpt = logStore.copyableExcerpt(aroundLine: aroundLine)
        guard !excerpt.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(excerpt, forType: .string)
        showFeedback("Copied log excerpt.")
    }

    private func showFeedback(_ message: String) {
        copiedFeedback = message
        feedbackTask?.cancel()
        feedbackTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(2200))
            guard !Task.isCancelled else { return }
            if copiedFeedback == message {
                copiedFeedback = nil
            }
        }
    }

    private func resetLocalState() {
        feedbackTask?.cancel()
        feedbackTask = nil
        highlightedLineNumber = nil
        scrollTargetLine = nil
        copiedFeedback = nil
        showOnDeviceSummary = false
        summaryManager.clearAll()
    }

    private func cleanupAndDismiss() {
        resetLocalState()
        logStore.clearAll()
        onDismiss()
    }

    private func stateColor(_ state: OpsCiBuildState) -> Color {
        switch state {
        case .passed: return .green
        case .failed: return .red
        case .running, .queued, .waiting: return .accentColor
        case .cancelled, .noBuild, .unknown: return .secondary
        }
    }

    private func gutterColor(for severity: CiLogLineSeverity, highlighted: Bool) -> Color {
        if highlighted { return .white }
        switch severity {
        case .error: return Color(red: 0xFF / 255.0, green: 0x80 / 255.0, blue: 0x80 / 255.0)
        case .warning: return Color(red: 0xFF / 255.0, green: 0xC8 / 255.0, blue: 0x66 / 255.0)
        case .normal: return Color.white.opacity(0.45)
        }
    }

    private func textColor(for severity: CiLogLineSeverity) -> Color {
        switch severity {
        case .error: return Color(red: 0xFF / 255.0, green: 0x99 / 255.0, blue: 0x99 / 255.0)
        case .warning: return Color(red: 0xFF / 255.0, green: 0xD5 / 255.0, blue: 0x80 / 255.0)
        case .normal: return consoleText
        }
    }

    private func rowBackground(for severity: CiLogLineSeverity, highlighted: Bool) -> Color {
        if highlighted {
            return Color.red.opacity(0.32)
        }
        switch severity {
        case .error: return Color.red.opacity(0.16)
        case .warning: return Color.orange.opacity(0.12)
        case .normal: return Color.clear
        }
    }
}
#endif
