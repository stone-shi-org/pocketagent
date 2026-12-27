#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native searchable CI Build Log Viewer sheet (PA-395).
///
/// Features:
/// - Bounded, sanitized CI build log tail from `GET [/h/<hostId>]/api/ci/agent-builds/:id/logs`.
/// - Live search filter + **Jump to Error** chip cycling through detected failure lines.
/// - **Copy Excerpt** button (copies error neighborhood or selected line ±5 lines).
/// - 1-tap **Send Failure to Agent** (`POST [/h/<hostId>]/api/ci/agent-builds/:id/send-failure`),
///   strictly explicit human tap only.
/// - Strictly memory-only: clears immediately on dismiss, App Lock, logout, or server switch.
public struct NativeCiLogView: View {
    @ObservedObject public var logStore: NativeCiLogStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile?
    public let request: CiLogViewerRequest
    public let onOpenRoute: (String) -> Void
    public let onFailureSent: (String, String?) -> Void
    public let onDismiss: () -> Void

    @State private var highlightedLineNumber: Int?
    @State private var scrollTargetLine: Int?
    @State private var copiedFeedback: String?

    private let consoleBg = Color(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x13 / 255.0)
    private let consoleGutterBg = Color(red: 0x11 / 255.0, green: 0x15 / 255.0, blue: 0x1D / 255.0)
    private let consoleText = Color(red: 0xE6 / 255.0, green: 0xEC / 255.0, blue: 0xF5 / 255.0)

    public init(
        logStore: NativeCiLogStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        request: CiLogViewerRequest,
        onOpenRoute: @escaping (String) -> Void,
        onFailureSent: @escaping (String, String?) -> Void = { _, _ in },
        onDismiss: @escaping () -> Void
    ) {
        self.logStore = logStore
        self.appLock = appLock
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
        NavigationStack {
            Group {
                if appLock.isLocked {
                    lockedPlaceholder
                } else {
                    VStack(spacing: 0) {
                        headerMetaBar
                        actionToolbarBar

                        if let copiedFeedback {
                            HStack(spacing: 8) {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(PocketTheme.ok)
                                Text(copiedFeedback)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PocketTheme.text)
                                Spacer()
                            }
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(PocketTheme.ok.opacity(0.12))
                            .accessibilityIdentifier("ciLog.feedbackBanner")
                        }

                        logBodyView
                    }
                }
            }
            .navigationTitle("CI Build Logs")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await logStore.load(profile: profile, request: request)
                        }
                    } label: {
                        if logStore.isLoading {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(appLock.isLocked || logStore.isLoading)
                    .accessibilityLabel("Reload build logs")
                    .accessibilityIdentifier("ciLog.refreshButton")
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        cleanupAndDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("ciLog.doneButton")
                }
            }
            .searchable(
                text: $logStore.searchQuery,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Search build log output"
            )
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(.light)
        .accessibilityIdentifier("ciLog.sheet")
        .task(id: request.id) {
            guard AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appLock.isLocked) else {
                cleanupAndDismiss()
                return
            }
            await logStore.load(profile: profile, request: request)
            if let firstErr = logStore.errorLineNumbers.first {
                highlightedLineNumber = firstErr
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                cleanupAndDismiss()
            }
        }
        .onDisappear {
            logStore.clearAll()
        }
    }

    // MARK: - Header & Action Bar

    private var headerMetaBar: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 8) {
                Text(effectiveState.displayLabel)
                    .font(.caption2.weight(.bold))
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(stateColor(effectiveState).opacity(0.16), in: Capsule())
                    .foregroundStyle(stateColor(effectiveState))

                Text(effectiveBuildKey)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)

                Spacer(minLength: 4)

                if let hostLabel = request.hostLabel, !hostLabel.isEmpty {
                    Text(hostLabel)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(PocketTheme.elevated, in: Capsule())
                        .foregroundStyle(PocketTheme.textDim)
                }
            }

            HStack(spacing: 6) {
                Text("\(request.repoName) · \(request.branch)")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .lineLimit(1)

                if let res = logStore.response {
                    Text("· \(res.lineCount) L")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(PocketTheme.textDim)
                    if res.truncated {
                        Label("Tail capped", systemImage: "scissors")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.warn)
                    }
                }
            }

            if let jobs = logStore.response?.jobs, !jobs.isEmpty {
                Text("Jobs: \(jobs.joined(separator: ", "))")
                    .font(.caption2.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
    }

    private var actionToolbarBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                if !logStore.errorLineNumbers.isEmpty {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        logStore.searchQuery = ""
                        if let lineNo = logStore.jumpToNextError() {
                            highlightedLineNumber = lineNo
                            scrollTargetLine = lineNo
                        }
                    } label: {
                        Label(
                            "Jump to Error (\(logStore.errorLineNumbers.count))",
                            systemImage: "exclamationmark.octagon.fill"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(PocketTheme.danger, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("ciLog.jumpToErrorChip")
                }

                Button {
                    copyExcerpt(aroundLine: highlightedLineNumber)
                } label: {
                    Label("Copy Excerpt", systemImage: "doc.on.doc")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(PocketTheme.elevated, in: Capsule())
                        .overlay(Capsule().stroke(PocketTheme.borderStrong, lineWidth: 0.5))
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || logStore.lines.isEmpty)
                .accessibilityIdentifier("ciLog.copyExcerptButton")

                if effectiveState == .failed {
                    sendFailureButton
                }

                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    let route = request.chatRoute
                    cleanupAndDismiss()
                    onOpenRoute(route)
                } label: {
                    Label("Open Chat", systemImage: "bubble.left.and.bubble.right")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("ciLog.openChatButton")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
        }
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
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
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(PocketTheme.accent, in: Capsule())
            }
            .buttonStyle(.plain)
            .disabled(appLock.isLocked)
            .accessibilityIdentifier("ciLog.sendFailureButton")

        case .sending:
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Sending…")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PocketTheme.textDim)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(PocketTheme.elevated, in: Capsule())

        case .sent(let delivery, let targetRoute):
            Button {
                guard !appLock.isLocked else { return }
                cleanupAndDismiss()
                onOpenRoute(targetRoute)
            } label: {
                Label(
                    delivery == "queued" ? "Queued · Open" : "Sent · Open",
                    systemImage: "checkmark.circle.fill"
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(PocketTheme.ok, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("ciLog.sentOpenButton")

        case .failed(let message):
            Button {
                triggerSendFailure()
            } label: {
                Label("Retry Send", systemImage: "arrow.clockwise")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.danger)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(PocketTheme.danger.opacity(0.14), in: Capsule())
            }
            .buttonStyle(.plain)
            .help(message)
            .accessibilityIdentifier("ciLog.retrySendButton")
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
                    .foregroundStyle(PocketTheme.textDim)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(PocketTheme.background)
        } else if let error = logStore.errorMessage {
            VStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.title2)
                    .foregroundStyle(PocketTheme.warn)
                Text(error)
                    .font(.subheadline)
                    .foregroundStyle(PocketTheme.text)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(PocketTheme.background)
            .accessibilityIdentifier("ciLog.errorState")
        } else if logStore.filteredLines.isEmpty {
            VStack(spacing: 10) {
                Image(systemName: logStore.searchQuery.isEmpty ? "doc.text" : "magnifyingglass")
                    .font(.title2)
                    .foregroundStyle(PocketTheme.textDim)
                Text(
                    logStore.searchQuery.isEmpty
                        ? "No log output was returned for this build."
                        : "No log lines matching \"\(logStore.searchQuery)\"."
                )
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(PocketTheme.background)
        } else {
            let visibleLines = logStore.filteredLines
            let gutterWidth = CGFloat(max(3, String(logStore.lines.count).count) * 8 + 14)

            ScrollViewReader { proxy in
                ScrollView(.vertical) {
                    ScrollView(.horizontal, showsIndicators: true) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(visibleLines) { line in
                                logLineRow(line, gutterWidth: gutterWidth)
                                    .id(line.lineNumber)
                            }
                        }
                        .frame(minWidth: 360, alignment: .leading)
                        .padding(.vertical, 6)
                    }
                }
                .background(consoleBg)
                .onChange(of: scrollTargetLine) { _, target in
                    guard let target else { return }
                    withAnimation(.easeInOut(duration: 0.2)) {
                        proxy.scrollTo(target, anchor: .center)
                    }
                }
            }
        }
    }

    private func logLineRow(_ line: CiLogLine, gutterWidth: CGFloat) -> some View {
        let isHighlighted = highlightedLineNumber == line.lineNumber
        return HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text("\(line.lineNumber)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(gutterColor(for: line.severity, highlighted: isHighlighted))
                .frame(width: gutterWidth, alignment: .trailing)
                .padding(.trailing, 8)
                .padding(.vertical, 2.5)
                .background(isHighlighted ? PocketTheme.danger.opacity(0.42) : consoleGutterBg)

            Text(line.text.isEmpty ? " " : line.text)
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(textColor(for: line.severity))
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 10)
                .padding(.vertical, 2.5)

            Spacer(minLength: 16)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(rowBackground(for: line.severity, highlighted: isHighlighted))
        .contentShape(Rectangle())
        .onTapGesture {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            highlightedLineNumber = line.lineNumber
        }
        .contextMenu {
            Button {
                UIPasteboard.general.string = line.text
                showCopiedFeedback("Copied line \(line.lineNumber).")
            } label: {
                Label("Copy Line", systemImage: "doc.on.doc")
            }
            Button {
                copyExcerpt(aroundLine: line.lineNumber)
            } label: {
                Label("Copy Excerpt Around Line \(line.lineNumber)", systemImage: "text.quote")
            }
        }
        .accessibilityIdentifier("ciLog.line.\(line.lineNumber)")
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to inspect CI build logs.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
    }

    // MARK: - Helpers

    private func triggerSendFailure() {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        Task {
            if let outcome = await logStore.sendFailureToAgent(
                profile: profile,
                request: request,
                explicitUserAction: true
            ) {
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                onFailureSent(outcome.watchId, request.hostID)
                showCopiedFeedback(
                    outcome.delivery == "queued"
                        ? "Failure log queued for agent."
                        : "Sent failure log to agent."
                )
            } else if case .failed(let msg) = logStore.sendState {
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showCopiedFeedback(msg)
            }
        }
    }

    private func copyExcerpt(aroundLine: Int?) {
        guard !appLock.isLocked else { return }
        let excerpt = logStore.copyableExcerpt(aroundLine: aroundLine)
        guard !excerpt.isEmpty else { return }
        UIPasteboard.general.string = excerpt
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        showCopiedFeedback("Copied log excerpt.")
    }

    private func showCopiedFeedback(_ message: String) {
        copiedFeedback = message
        Task {
            try? await Task.sleep(nanoseconds: 2_200_000_000)
            if copiedFeedback == message {
                copiedFeedback = nil
            }
        }
    }

    private func stateColor(_ state: OpsCiBuildState) -> Color {
        switch state {
        case .passed: return PocketTheme.ok
        case .failed: return PocketTheme.danger
        case .running, .queued, .waiting: return PocketTheme.accent
        case .cancelled, .noBuild, .unknown: return PocketTheme.textDim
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
            return PocketTheme.danger.opacity(0.32)
        }
        switch severity {
        case .error: return PocketTheme.danger.opacity(0.16)
        case .warning: return PocketTheme.warn.opacity(0.12)
        case .normal: return Color.clear
        }
    }

    private func cleanupAndDismiss() {
        logStore.clearAll()
        onDismiss()
    }
}
#endif
