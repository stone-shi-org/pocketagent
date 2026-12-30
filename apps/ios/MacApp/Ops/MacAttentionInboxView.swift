#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Attention & Triage Inbox view reusing Foundation-only
/// `AttentionInboxStore` (PA-419, mirrors iOS PA-357 `AttentionInboxView`).
///
/// Surfaces strictly memory-only triage items without waiting on WebKit:
/// 1. **Pending Tool Approvals** — explicit human-click **Allow / Deny** buttons
///    (and non-full-swipe actions); zero timers, never auto-approving.
/// 2. **Shared Browser Help Handoffs** — 1-click jump to Full Web.
/// 3. **Failed CI Builds** — Bamboo/Forgejo failures with **Send failure**,
///    optional **Diff**, and **Open** session actions.
/// 4. **Knowledge Studio Due Reviews & Daily Digest** — due learning reviews
///    plus interactive checkboxes for the latest `inbox/digest-*.md` note.
///
/// Security & privacy invariants:
/// - Strictly memory-only (zero disk or `UserDefaults` persistence).
/// - Immediately hidden, dismissed, and wiped on App Lock, logout, server switch,
///   or server deletion.
public struct MacAttentionInboxView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var inboxStore: AttentionInboxStore

    public let profile: ServerProfile?
    public let activeHostID: String?
    public let initialSection: AttentionInboxSection?
    public let onOpenRoute: (String) -> Void
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)?
    public let onOpenCiLogViewer: ((CiLogViewerRequest) -> Void)?
    public let onOpenOpsConsole: ((MacOpsConsoleTab, String?) -> Void)?
    public let onStartFlashcardStudy: ((MacFlashcardStudyRequest) -> Void)?
    public let onOpenImportTriage: ((MacImportTriageRequest) -> Void)?
    public let onInboxWebEvent: (AttentionInboxWebEventPayload) -> Void
    public let onDismiss: () -> Void

    @State private var feedbackToast: String?
    @State private var feedbackIsError = false
    @State private var didScrollToInitialSection = false

    public init(
        appState: MacAppState,
        inboxStore: AttentionInboxStore,
        profile: ServerProfile?,
        activeHostID: String? = nil,
        initialSection: AttentionInboxSection? = nil,
        onOpenRoute: @escaping (String) -> Void,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)? = nil,
        onOpenCiLogViewer: ((CiLogViewerRequest) -> Void)? = nil,
        onOpenOpsConsole: ((MacOpsConsoleTab, String?) -> Void)? = nil,
        onStartFlashcardStudy: ((MacFlashcardStudyRequest) -> Void)? = nil,
        onOpenImportTriage: ((MacImportTriageRequest) -> Void)? = nil,
        onInboxWebEvent: @escaping (AttentionInboxWebEventPayload) -> Void = { _ in },
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.inboxStore = inboxStore
        self.profile = profile
        self.activeHostID = activeHostID
        self.initialSection = initialSection
        self.onOpenRoute = onOpenRoute
        self.onOpenBrowser = onOpenBrowser
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenCiLogViewer = onOpenCiLogViewer
        self.onOpenOpsConsole = onOpenOpsConsole
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenImportTriage = onOpenImportTriage
        self.onInboxWebEvent = onInboxWebEvent
        self.onDismiss = onDismiss
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked {
                lockedPlaceholderView
            } else {
                inboxListView
            }
        }
        .frame(minWidth: 560, idealWidth: 660, minHeight: 440, idealHeight: 580)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macInbox.sheet")
        .task(id: "\(profile?.id.uuidString ?? "none"):\(activeHostID ?? "local")") {
            guard !appState.isLocked,
                  AppLockPolicy.allowsAttentionInboxPresentation(isLocked: appState.isLocked) else {
                inboxStore.setLocked(appState.isLocked)
                onDismiss()
                return
            }
            await inboxStore.refresh(for: profile, activeHostID: activeHostID)
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                clearTransientState()
                inboxStore.setLocked(true)
                onDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            clearTransientState()
            if appState.isLocked {
                onDismiss()
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            clearTransientState()
        }
        .onChange(of: profile?.id) { _, _ in
            clearTransientState()
        }
    }

    private func clearTransientState() {
        feedbackToast = nil
        feedbackIsError = false
        didScrollToInitialSection = false
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "tray.full.fill")
                .font(.title3)
                .foregroundStyle(inboxStore.approvals.isEmpty ? Color.accentColor : Color.orange)

            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text("Attention Inbox")
                        .font(.headline)
                    if !appState.isLocked && inboxStore.totalBadgeCount > 0 {
                        Text("\(inboxStore.totalBadgeCount)")
                            .font(.caption2.weight(.bold).monospacedDigit())
                            .foregroundStyle(.white)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(inboxStore.approvals.isEmpty ? Color.accentColor : Color.red, in: Capsule())
                    }
                }
                if let profile {
                    Text(profile.name)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer()

            if let onOpenOpsConsole {
                Button {
                    guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appState.isLocked) else { return }
                    onOpenOpsConsole(.cron, activeHostID)
                    onDismiss()
                } label: {
                    Label("Ops Console", systemImage: "clock.badge.checkmark")
                        .font(.caption.weight(.medium))
                }
                .controlSize(.small)
                .disabled(appState.isLocked || profile == nil)
                .help("Open Cron, Webhooks & CI Ops Console (⌘⌥O)")
                .accessibilityIdentifier("macInbox.opsConsoleButton")
            }

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    await inboxStore.refresh(for: profile, activeHostID: activeHostID)
                }
            } label: {
                if inboxStore.isLoading {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Label("Refresh", systemImage: "arrow.clockwise")
                        .labelStyle(.iconOnly)
                }
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked || inboxStore.isLoading || profile == nil)
            .help("Refresh Attention Inbox")
            .accessibilityLabel("Refresh Attention Inbox")
            .accessibilityIdentifier("macInbox.refreshButton")

            Button("Done", action: onDismiss)
                .keyboardShortcut(.escape, modifiers: [])
                .controlSize(.regular)
                .accessibilityIdentifier("macInbox.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var lockedPlaceholderView: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to view your Attention Inbox.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }

    // MARK: - Main List

    private var inboxListView: some View {
        ScrollViewReader { proxy in
            List {
                if let feedbackToast {
                    Section {
                        HStack(spacing: 8) {
                            Image(systemName: feedbackIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                                .foregroundStyle(feedbackIsError ? Color.red : Color.green)
                            Text(feedbackToast)
                                .font(.caption)
                            Spacer()
                            Button {
                                self.feedbackToast = nil
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption2.weight(.bold))
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .accessibilityIdentifier("macInbox.feedbackBanner")
                }

                if let errorMessage = inboxStore.errorMessage {
                    Section {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.circle.fill")
                                .foregroundStyle(.red)
                            Text(errorMessage)
                                .font(.caption)
                                .foregroundStyle(.red)
                        }
                    }
                    .accessibilityIdentifier("macInbox.errorBanner")
                }

                if inboxStore.isLoading && inboxStore.isEmpty && inboxStore.lastRefreshedAt == nil {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                                .controlSize(.small)
                            Text("Loading approvals, CI builds, due reviews, and digest…")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 20)
                    }
                } else if inboxStore.isEmpty && inboxStore.errorMessage == nil {
                    if inboxStore.partialWarnings.isEmpty {
                        Section {
                            VStack(spacing: 8) {
                                Image(systemName: "checkmark.seal.fill")
                                    .font(.system(size: 34))
                                    .foregroundStyle(.green)
                                Text("All clear")
                                    .font(.headline)
                                Text("No blocking approvals, failed CI builds, due reviews, or digest items right now.")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                        }
                        .accessibilityIdentifier("macInbox.emptyState")
                    } else {
                        Section {
                            VStack(spacing: 8) {
                                Image(systemName: "wifi.exclamationmark")
                                    .font(.system(size: 32))
                                    .foregroundStyle(.orange)
                                Text("Could not refresh inbox")
                                    .font(.headline)
                                Text("The server could not be reached. Click Refresh to retry once connected.")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 24)
                        }
                        .accessibilityIdentifier("macInbox.offlineState")
                    }
                }

                if !inboxStore.browserHelps.isEmpty {
                    browserHelpsSection
                }

                if !inboxStore.approvals.isEmpty {
                    approvalsSection
                        .id("section-approvals")
                }

                if !inboxStore.ciFailures.isEmpty {
                    ciFailuresSection
                        .id("section-ci")
                }

                if !inboxStore.dueReviews.isEmpty {
                    dueReviewsSection
                        .id("section-reviews")
                }

                if let digest = inboxStore.digest, !digest.items.isEmpty {
                    digestSection(digest)
                        .id("section-digest")
                }

                if !inboxStore.partialWarnings.isEmpty {
                    Section {
                        ForEach(inboxStore.partialWarnings, id: \.self) { warning in
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.caption)
                                    .foregroundStyle(.orange)
                                    .padding(.top, 1)
                                Text(warning)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    } header: {
                        Text("Partial Load Warnings")
                    }
                    .accessibilityIdentifier("macInbox.partialWarningsSection")
                }
            }
            .listStyle(.inset)
            .refreshable {
                guard !appState.isLocked else { return }
                await inboxStore.refresh(for: profile, activeHostID: activeHostID)
            }
            .onChange(of: inboxStore.lastRefreshedAt) { _, refreshed in
                guard refreshed != nil, !didScrollToInitialSection, let target = initialSection else { return }
                didScrollToInitialSection = true
                if let targetID = scrollTargetID(for: target) {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        proxy.scrollTo(targetID, anchor: .top)
                    }
                }
            }
        }
    }

    private func scrollTargetID(for section: AttentionInboxSection) -> String? {
        switch section {
        case .approvals:
            return inboxStore.approvals.isEmpty ? nil : "section-approvals"
        case .ci:
            return inboxStore.ciFailures.isEmpty ? nil : "section-ci"
        case .digest:
            if !inboxStore.dueReviews.isEmpty { return "section-reviews" }
            if !(inboxStore.digest?.items.isEmpty ?? true) { return "section-digest" }
            return nil
        }
    }

    // MARK: - Section 0: Shared Browser Help Needed

    private var browserHelpsSection: some View {
        Section {
            ForEach(inboxStore.browserHelps) { item in
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "globe.badge.chevron.backward")
                        .font(.title3)
                        .foregroundStyle(.orange)
                        .padding(.top, 2)

                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(item.chatTitle)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                            hostBadge(hostID: item.hostID, hostLabel: item.hostLabel)
                        }
                        Text(item.reason)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    Spacer(minLength: 8)

                    HStack(spacing: 6) {
                        if let onOpenBrowser {
                            Button {
                                guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appState.isLocked) else { return }
                                onOpenBrowser(item.openRequest)
                            } label: {
                                Label("Take Over", systemImage: "cursorarrow.click.2")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.orange)
                            .controlSize(.small)
                            .disabled(appState.isLocked)
                            .accessibilityIdentifier("macInbox.browserHelp.takeOver.\(item.browserID)")

                            Button {
                                guard !appState.isLocked else { return }
                                onOpenRoute(item.route)
                                onDismiss()
                            } label: {
                                Label("Full Web", systemImage: "safari")
                                    .font(.caption.weight(.medium))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(appState.isLocked)
                            .accessibilityIdentifier("macInbox.browserHelp.open.\(item.browserID)")
                        } else {
                            Button {
                                guard !appState.isLocked else { return }
                                onOpenRoute(item.route)
                                onDismiss()
                            } label: {
                                Label("Open in Web", systemImage: "safari")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .disabled(appState.isLocked)
                            .accessibilityIdentifier("macInbox.browserHelp.open.\(item.browserID)")
                        }
                    }
                }
                .padding(.vertical, 4)
            }
        } header: {
            sectionHeader(
                title: "Shared Browser Help Needed",
                systemImage: "globe",
                count: inboxStore.browserHelps.count,
                tint: .orange
            )
        }
    }

    // MARK: - Section 1: Pending Tool Approvals (Explicit Action Only)

    private var approvalsSection: some View {
        Section {
            ForEach(inboxStore.approvals) { item in
                approvalRow(item)
                    .swipeActions(edge: .leading, allowsFullSwipe: false) {
                        if item.canSwipeDecide {
                            Button {
                                handleApprovalDecision(item, decision: .allow)
                            } label: {
                                Label("Allow", systemImage: "checkmark.circle.fill")
                            }
                            .tint(.green)
                        }
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        if item.canSwipeDecide {
                            Button(role: .destructive) {
                                handleApprovalDecision(item, decision: .deny)
                            } label: {
                                Label("Deny", systemImage: "xmark.circle.fill")
                            }
                            .tint(.red)
                        }
                    }
            }
        } header: {
            sectionHeader(
                title: "Pending Tool Approvals",
                systemImage: "hand.raised.fill",
                count: inboxStore.approvals.count,
                tint: .red
            )
        } footer: {
            Text("Approvals require explicit action and never auto-approve or time out. Open a row to inspect full tool arguments before allowing.")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .accessibilityIdentifier("macInbox.approvalsSection")
    }

    private func approvalRow(_ item: AttentionApprovalItem) -> some View {
        let isBusy = inboxStore.inFlightApprovalIDs.contains(item.id)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: item.agentKind == .coding ? "cpu.fill" : "sparkles")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.red)
                    .frame(width: 26, height: 26)
                    .background(Color.red.opacity(0.12), in: Circle())

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(item.title)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(2)
                        hostBadge(hostID: item.hostID, hostLabel: item.hostLabel)
                    }
                    Text(
                        item.canSwipeDecide
                            ? (item.pendingCount > 1
                                ? "\(item.agentKind.shortLabel) · \(item.pendingCount) pending · Open session to inspect tool details"
                                : "\(item.agentKind.shortLabel) · Open session to inspect tool details")
                            : "\(item.agentKind.shortLabel) · Interactive prompt — open session to respond"
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }

                Spacer(minLength: 4)

                if isBusy {
                    ProgressView()
                        .controlSize(.small)
                }
            }

            HStack(spacing: 8) {
                if item.canSwipeDecide {
                    Button {
                        handleApprovalDecision(item, decision: .allow)
                    } label: {
                        Label("Allow", systemImage: "checkmark")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.green)
                    .controlSize(.small)
                    .disabled(isBusy || appState.isLocked)
                    .accessibilityIdentifier("macInbox.approval.allow.\(item.id)")

                    Button(role: .destructive) {
                        handleApprovalDecision(item, decision: .deny)
                    } label: {
                        Label("Deny", systemImage: "xmark")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(.red)
                    .controlSize(.small)
                    .disabled(isBusy || appState.isLocked)
                    .accessibilityIdentifier("macInbox.approval.deny.\(item.id)")
                }

                Spacer()

                if item.agentKind == .coding, let onOpenDiffViewer {
                    Button {
                        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                        onOpenDiffViewer(DiffViewerOpenRequest(
                            sessionId: item.sessionID,
                            hostId: item.hostID,
                            kind: .session,
                            initialTab: .diff
                        ))
                        onDismiss()
                    } label: {
                        Label("Diff", systemImage: "doc.text.magnifyingglass")
                            .font(.caption)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isBusy || appState.isLocked)
                    .accessibilityIdentifier("macInbox.approval.diff.\(item.sessionID)")
                }

                Button("Open Session") {
                    guard !appState.isLocked else { return }
                    onOpenRoute(item.route)
                    onDismiss()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isBusy || appState.isLocked)
                .accessibilityIdentifier("macInbox.approval.open.\(item.sessionID)")
            }
        }
        .padding(.vertical, 4)
        .accessibilityIdentifier("macInbox.approvalRow.\(item.sessionID)")
    }

    // MARK: - Section 2: Failed CI Builds

    private var ciFailuresSection: some View {
        Section {
            ForEach(inboxStore.ciFailures) { item in
                ciFailureRow(item)
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button {
                            handleDismissCIFailure(item)
                        } label: {
                            Label("Dismiss", systemImage: "checkmark.circle")
                        }
                        .tint(.secondary)
                    }
            }
        } header: {
            HStack(spacing: 8) {
                sectionHeader(
                    title: "Failed CI Builds",
                    systemImage: "xmark.octagon.fill",
                    count: inboxStore.ciFailures.count,
                    tint: .orange
                )
                Button {
                    handleClearAllCIFailures()
                } label: {
                    if inboxStore.isClearingAllCIFailures {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Text("Clear all")
                            .font(.caption2.weight(.semibold))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(appState.isLocked || inboxStore.isClearingAllCIFailures || !inboxStore.inFlightDismissCIIDs.isEmpty)
                .help("Mark all failed CI builds as seen")
                .accessibilityIdentifier("macInbox.ci.clearAll")
            }
        }
        .accessibilityIdentifier("macInbox.ciSection")
    }

    private func ciFailureRow(_ item: AttentionCIFailureItem) -> some View {
        let isDismissing = inboxStore.inFlightDismissCIIDs.contains(item.id) || inboxStore.isClearingAllCIFailures
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.red)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(item.repoName)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                        if let buildKey = item.buildKey, !buildKey.isEmpty {
                            Text(buildKey)
                                .font(.caption2.monospaced().weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(Color.red.opacity(0.12), in: Capsule())
                                .foregroundStyle(.red)
                        }
                        hostBadge(hostID: item.hostID, hostLabel: item.hostLabel)
                    }
                    Text("\(item.branch) · \(item.chatTitle)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer()

                Button {
                    handleDismissCIFailure(item)
                } label: {
                    if isDismissing {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Label("Dismiss", systemImage: "xmark")
                            .font(.caption2.weight(.medium))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(appState.isLocked || isDismissing)
                .help("Mark this failed CI build as seen")
                .accessibilityLabel("Dismiss failed CI build \(item.repoName)")
                .accessibilityIdentifier("macInbox.ci.dismiss.\(item.watchID)")
            }

            HStack(spacing: 8) {
                switch item.sendState {
                case .idle:
                    Button {
                        handleSendCIFailure(item)
                    } label: {
                        Label("Send failure", systemImage: "paperplane.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macInbox.ci.sendFailure.\(item.watchID)")

                case .sending:
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.mini)
                        Text("Sending logs…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                case .sent(let delivery, let targetRoute):
                    Button {
                        guard !appState.isLocked else { return }
                        onOpenRoute(targetRoute)
                        onDismiss()
                    } label: {
                        Label(
                            delivery == "queued" ? "Queued · Open" : "Sent · Open",
                            systemImage: "checkmark.circle.fill"
                        )
                        .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .tint(.green)
                    .controlSize(.small)

                case .failed(let message):
                    HStack(spacing: 8) {
                        Text(message)
                            .font(.caption2)
                            .foregroundStyle(.red)
                            .lineLimit(2)
                        Button("Retry") {
                            handleSendCIFailure(item)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }

                Spacer()

                if let onOpenCiLogViewer {
                    Button {
                        guard AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appState.isLocked) else { return }
                        onOpenCiLogViewer(MacOpsPolicy.ciLogRequest(from: item))
                        onDismiss()
                    } label: {
                        Label("Logs", systemImage: "doc.plaintext")
                            .font(.caption)
                    }
                    .buttonStyle(.bordered)
                    .tint(.red)
                    .controlSize(.small)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macInbox.ci.viewLogs.\(item.watchID)")
                }

                if let sessionID = item.sessionID, !sessionID.isEmpty, let onOpenDiffViewer {
                    Button {
                        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else { return }
                        onOpenDiffViewer(DiffViewerOpenRequest(
                            sessionId: sessionID,
                            hostId: item.hostID,
                            kind: .session,
                            initialTab: .diff
                        ))
                        onDismiss()
                    } label: {
                        Label("Diff", systemImage: "doc.text.magnifyingglass")
                            .font(.caption)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macInbox.ci.diff.\(item.watchID)")
                }

                Button("Open") {
                    guard !appState.isLocked else { return }
                    onOpenRoute(item.chatRoute)
                    onDismiss()
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macInbox.ci.open.\(item.watchID)")
            }
        }
        .padding(.vertical, 4)
    }

    // MARK: - Section 3A: Knowledge Studio Due Reviews

    private var dueReviewsSection: some View {
        Section {
            ForEach(inboxStore.dueReviews) { review in
                HStack(spacing: 10) {
                    Text("L\(review.mastery)")
                        .font(.caption2.monospaced().weight(.bold))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(Color.accentColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 5))
                        .foregroundStyle(Color.accentColor)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(review.title)
                            .font(.subheadline.weight(.medium))
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        HStack(spacing: 5) {
                            Text(review.trackTitle)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            Text("·")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Text(review.vaultName)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            Text("·")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            Text(review.overdueDays > 0 ? "\(review.overdueDays)d overdue" : "Due today")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(review.overdueDays > 0 ? Color.orange : Color.accentColor)
                        }
                    }

                    Spacer()

                    if let onStartFlashcardStudy {
                        Button {
                            guard !appState.isLocked,
                                  AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appState.isLocked) else { return }
                            onStartFlashcardStudy(MacNotesPolicy.flashcardRequest(from: review))
                        } label: {
                            Label("Study", systemImage: "rectangle.stack.fill")
                                .font(.caption.weight(.semibold))
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(appState.isLocked)
                        .accessibilityIdentifier("macInbox.reviewStudy.\(review.path)")
                    }

                    if let onOpenImportTriage {
                        Button {
                            guard !appState.isLocked,
                                  AppLockPolicy.allowsImportTriagePresentation(isLocked: appState.isLocked) else { return }
                            onOpenImportTriage(MacImportTriageRequest(
                                vaultID: review.vaultID,
                                vaultName: review.vaultName,
                                hostID: review.hostID
                            ))
                        } label: {
                            Image(systemName: "tray.and.arrow.down")
                                .font(.caption)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(appState.isLocked)
                        .help("Open Knowledge Studio Import Triage for \(review.vaultName)")
                    }

                    Button {
                        guard !appState.isLocked else { return }
                        onOpenRoute(review.route)
                        onDismiss()
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                            .font(.caption)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(appState.isLocked)
                    .help("Open lesson note")
                }
                .padding(.vertical, 2)
                .accessibilityIdentifier("macInbox.reviewRow.\(review.path)")
            }
        } header: {
            HStack {
                sectionHeader(
                    title: "Knowledge Studio Due Reviews",
                    systemImage: "book.pages.fill",
                    count: inboxStore.dueReviews.count,
                    tint: .accentColor
                )
                Spacer()
                if let onStartFlashcardStudy, let first = inboxStore.dueReviews.first {
                    Button {
                        guard !appState.isLocked,
                              AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appState.isLocked) else { return }
                        onStartFlashcardStudy(MacNotesPolicy.flashcardRequest(from: first))
                    } label: {
                        Label("Study Deck", systemImage: "rectangle.stack.fill")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macInbox.studyAllDueButton")
                }
            }
        }
        .accessibilityIdentifier("macInbox.reviewsSection")
    }

    // MARK: - Section 3B: Daily Digest Triage (`inbox/digest-*.md`)

    private func digestSection(_ digest: AttentionDigestDocument) -> some View {
        Section {
            ForEach(digest.items) { item in
                let isToggling = inboxStore.inFlightDigestLines.contains(item.line)
                Button {
                    handleToggleDigestItem(item, digest: digest)
                } label: {
                    HStack(alignment: .top, spacing: 10) {
                        Group {
                            if isToggling {
                                ProgressView()
                                    .controlSize(.small)
                                    .frame(width: 18, height: 18)
                            } else {
                                Image(systemName: item.checked ? "checkmark.square.fill" : "square")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(item.checked ? Color.green : Color.secondary)
                            }
                        }
                        .padding(.top, 1)

                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.label)
                                .font(.subheadline)
                                .foregroundStyle(item.checked ? .secondary : .primary)
                                .strikethrough(item.checked)
                                .multilineTextAlignment(.leading)

                            if let section = item.section, !section.isEmpty {
                                Text(section)
                                    .font(.caption2.weight(.medium))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1)
                                    .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                                    .foregroundStyle(.secondary)
                            }
                        }

                        Spacer(minLength: 4)
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(appState.isLocked || !inboxStore.inFlightDigestLines.isEmpty)
                .accessibilityLabel(item.label)
                .accessibilityValue(item.checked ? "Checked" : "Unchecked")
                .accessibilityIdentifier("macInbox.digest.checkbox.\(item.line)")
            }

            Button {
                guard !appState.isLocked else { return }
                onOpenRoute(digest.route)
                onDismiss()
            } label: {
                HStack {
                    Label("Open \(digest.path)", systemImage: "doc.text")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Color.accentColor)
                    Spacer()
                    Image(systemName: "arrow.up.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macInbox.digest.openNoteButton")
        } header: {
            HStack {
                Label("Daily Digest Triage", systemImage: "checklist")
                Spacer()
                Text("\(digest.checkedCount)/\(digest.items.count)")
                    .font(.caption2.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.secondary)
            }
        } footer: {
            Text("Toggle checkboxes from \(digest.path) directly via your vault's task toggle API.")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .accessibilityIdentifier("macInbox.digestSection")
    }

    // MARK: - Helpers

    private func sectionHeader(title: String, systemImage: String, count: Int, tint: Color) -> some View {
        HStack(spacing: 6) {
            Label(title, systemImage: systemImage)
                .foregroundStyle(tint)
            Spacer()
            Text("\(count)")
                .font(.caption2.weight(.bold).monospacedDigit())
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(tint.opacity(0.14), in: Capsule())
                .foregroundStyle(tint)
        }
    }

    @ViewBuilder
    private func hostBadge(hostID: String?, hostLabel: String?) -> some View {
        if let profile,
           let badge = HostColorTagResolver.resolveBadge(
               for: profile,
               hostID: hostID,
               hostLabel: hostLabel
           ) {
            MacHostColorBadgePill(badge: badge, compact: true)
        } else if let hostLabel, !hostLabel.isEmpty {
            Text(hostLabel)
                .font(.caption2.weight(.medium))
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                .foregroundStyle(.secondary)
        }
    }

    // MARK: - Explicit User Action Handlers

    private func handleApprovalDecision(
        _ item: AttentionApprovalItem,
        decision: AttentionApprovalDecision
    ) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let outcome = await inboxStore.resolveApproval(
                itemID: item.id,
                decision: decision,
                explicitUserAction: true,
                profile: profile
            )
            switch outcome {
            case .resolved(let approvalID, let resolvedDecision):
                showFeedback(
                    resolvedDecision == .allow ? "Approved tool call." : "Denied tool call.",
                    isError: false
                )
                onInboxWebEvent(AttentionInboxWebEventPayload(
                    kind: .approvalResolved,
                    approvalId: approvalID,
                    hostId: item.hostID
                ))
            case .alreadyResolved(let approvalID):
                showFeedback("Approval was already resolved.", isError: false)
                onInboxWebEvent(AttentionInboxWebEventPayload(
                    kind: .approvalResolved,
                    approvalId: approvalID,
                    hostId: item.hostID
                ))
            case .requiresInApp(let route):
                onOpenRoute(route)
                onDismiss()
            case .needsReauth:
                showFeedback("Sign in required to respond to approvals.", isError: true)
            case .failed(let message):
                showFeedback(message, isError: true)
            case .deniedWhileLocked, .staleGeneration, .requiresExplicitUserAction, .notPending:
                break
            }
        }
    }

    private func handleSendCIFailure(_ item: AttentionCIFailureItem) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let outcome = await inboxStore.sendCIFailure(itemID: item.id, profile: profile)
            switch outcome {
            case .sent(let watchID, let delivery, _):
                showFeedback(
                    delivery == "queued" ? "CI failure queued for agent." : "CI failure sent to agent.",
                    isError: false
                )
                onInboxWebEvent(AttentionInboxWebEventPayload(
                    kind: .ciFailureSent,
                    watchId: watchID,
                    hostId: item.hostID
                ))
            case .notFound:
                showFeedback("CI build watch is no longer active.", isError: true)
            case .needsReauth:
                showFeedback("Sign in required to send CI failure logs.", isError: true)
            case .failed(let message):
                showFeedback(message, isError: true)
            case .deniedWhileLocked, .staleGeneration:
                break
            }
        }
    }

    private func handleDismissCIFailure(_ item: AttentionCIFailureItem) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let outcome = await inboxStore.dismissCIFailure(itemID: item.id, profile: profile)
            switch outcome {
            case .marked:
                showFeedback("Marked CI build as seen.", isError: false)
                onInboxWebEvent(AttentionInboxWebEventPayload(
                    kind: .ciFailuresSeen,
                    watchId: item.watchID,
                    hostId: item.hostID
                ))
            case .needsReauth:
                showFeedback("Sign in required to dismiss CI builds.", isError: true)
            case .failed(let message):
                showFeedback(message, isError: true)
            case .deniedWhileLocked, .staleGeneration:
                break
            }
        }
    }

    private func handleClearAllCIFailures() {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let outcome = await inboxStore.clearAllCIFailures(profile: profile)
            switch outcome {
            case .marked:
                showFeedback("Cleared failed CI builds.", isError: false)
                onInboxWebEvent(AttentionInboxWebEventPayload(kind: .ciFailuresSeen))
            case .needsReauth:
                showFeedback("Sign in required to dismiss CI builds.", isError: true)
            case .failed(let message):
                showFeedback(message, isError: true)
            case .deniedWhileLocked, .staleGeneration:
                break
            }
        }
    }

    private func handleToggleDigestItem(
        _ item: AttentionDigestCheckboxItem,
        digest: AttentionDigestDocument
    ) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            let outcome = await inboxStore.toggleDigestCheckbox(
                line: item.line,
                profile: profile,
                activeHostID: activeHostID
            )
            switch outcome {
            case .toggled:
                onInboxWebEvent(AttentionInboxWebEventPayload(
                    kind: .digestToggled,
                    hostId: digest.hostID,
                    vaultId: digest.vaultID,
                    path: digest.path
                ))
            case .conflictReloaded:
                showFeedback("Digest changed on disk — reloaded latest version.", isError: false)
            case .needsReauth:
                showFeedback("Sign in required to update digest checkboxes.", isError: true)
            case .failed(let message):
                showFeedback(message, isError: true)
            case .deniedWhileLocked, .noActiveDigest, .staleGeneration:
                break
            }
        }
    }

    private func showFeedback(_ message: String, isError: Bool) {
        feedbackToast = message
        feedbackIsError = isError
    }
}
#endif
