#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native 120 Hz SwiftUI Attention & Triage Inbox sheet (PA-357).
///
/// Surfaces three high-frequency mobile workflows without waiting on WebKit:
/// 1. **Pending Tool Approvals** — swipe-right Allow / swipe-left Deny
///    (`allowsFullSwipe: false` so accidental swipes never auto-approve) with
///    confirmation haptics + tap-to-open the full session in `WKWebView`.
/// 2. **Failed CI Builds** — Bamboo/Forgejo failures with one-tap
///    *Send failure to agent* or *Open session*.
/// 3. **Knowledge Studio Daily Digest & Due Reviews** — due learning reviews
///    plus interactive checkboxes for the latest `inbox/digest-*.md` note
///    persisted via existing vault task toggle APIs.
///
/// Memory-only state: never persisted to disk; automatically hidden and cleared
/// on App Lock, logout, server switch, or server delete.
public struct AttentionInboxView: View {
    @ObservedObject public var inboxStore: AttentionInboxStore
    @ObservedObject public var appLock: AppLockManager
    public let profile: ServerProfile?
    public let activeHostID: String?
    public let initialSection: AttentionInboxSection?
    public let onOpenRoute: (String) -> Void
    public let onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)?
    public let onOpenCiLogViewer: ((CiLogViewerRequest) -> Void)?
    public let onOpenOpsConsole: ((NativeOpsConsoleTab, String?) -> Void)?
    public let onOpenDeviceApproval: (() -> Void)?
    public let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    public let onStartFlashcardStudy: ((String, String, String?, String?) -> Void)?
    public let onOpenImportTriage: ((String, String, String?) -> Void)?
    public let defaultImportVault: (vaultID: String, vaultName: String, hostID: String?)?
    public let onInboxWebEvent: (AttentionInboxWebEventPayload) -> Void
    public let onDismiss: () -> Void

    @State private var feedbackToast: String?
    @State private var feedbackIsError = false

    public init(
        inboxStore: AttentionInboxStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        activeHostID: String? = nil,
        initialSection: AttentionInboxSection? = nil,
        onOpenRoute: @escaping (String) -> Void,
        onOpenDiffViewer: ((DiffViewerOpenRequest) -> Void)? = nil,
        onOpenCiLogViewer: ((CiLogViewerRequest) -> Void)? = nil,
        onOpenOpsConsole: ((NativeOpsConsoleTab, String?) -> Void)? = nil,
        onOpenDeviceApproval: (() -> Void)? = nil,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onStartFlashcardStudy: ((String, String, String?, String?) -> Void)? = nil,
        onOpenImportTriage: ((String, String, String?) -> Void)? = nil,
        defaultImportVault: (vaultID: String, vaultName: String, hostID: String?)? = nil,
        onInboxWebEvent: @escaping (AttentionInboxWebEventPayload) -> Void = { _ in },
        onDismiss: @escaping () -> Void
    ) {
        self.inboxStore = inboxStore
        self.appLock = appLock
        self.profile = profile
        self.activeHostID = activeHostID
        self.initialSection = initialSection
        self.onOpenRoute = onOpenRoute
        self.onOpenDiffViewer = onOpenDiffViewer
        self.onOpenCiLogViewer = onOpenCiLogViewer
        self.onOpenOpsConsole = onOpenOpsConsole
        self.onOpenDeviceApproval = onOpenDeviceApproval
        self.onOpenBrowser = onOpenBrowser
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onOpenImportTriage = onOpenImportTriage
        self.defaultImportVault = defaultImportVault
        self.onInboxWebEvent = onInboxWebEvent
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            Group {
                if appLock.isLocked {
                    lockedPlaceholderView
                } else {
                    inboxListView
                }
            }
            .background(PocketTheme.elevated.ignoresSafeArea())
            .navigationTitle("Attention Inbox")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await inboxStore.refresh(for: profile, activeHostID: activeHostID)
                        }
                    } label: {
                        if inboxStore.isLoading {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(appLock.isLocked || inboxStore.isLoading || profile == nil)
                    .pocketPointerEffect(.highlight, in: Circle())
                    .accessibilityLabel("Refresh Attention Inbox")
                    .accessibilityIdentifier("inbox.refreshButton")
                }

                ToolbarItemGroup(placement: .topBarTrailing) {
                    if let onOpenDeviceApproval {
                        Button {
                            guard AppLockPolicy.allowsDeviceApprovalPresentation(isLocked: appLock.isLocked) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenDeviceApproval()
                        } label: {
                            Image(systemName: "person.badge.key")
                        }
                        .disabled(appLock.isLocked || profile == nil)
                        .accessibilityLabel("Approve Device (PA-224)")
                        .accessibilityIdentifier("inbox.approveDeviceButton")
                    }

                    if let onOpenImportTriage,
                       let firstVault = (inboxStore.dueReviews.first.map { ($0.vaultID, $0.vaultName, $0.hostID) }
                           ?? inboxStore.digest.map { ($0.vaultID, $0.vaultName, $0.hostID) }
                           ?? defaultImportVault.map { ($0.vaultID, $0.vaultName, $0.hostID) }) {
                        Button {
                            guard AppLockPolicy.allowsImportTriagePresentation(isLocked: appLock.isLocked) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenImportTriage(firstVault.0, firstVault.1, firstVault.2)
                        } label: {
                            Image(systemName: "tray.and.arrow.down")
                        }
                        .disabled(appLock.isLocked || profile == nil)
                        .accessibilityLabel("Knowledge Studio Import Triage")
                        .accessibilityIdentifier("inbox.importTriageButton")
                    }

                    if let onOpenOpsConsole {
                        Button {
                            guard AppLockPolicy.allowsOpsConsolePresentation(isLocked: appLock.isLocked) else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenOpsConsole(.cron, activeHostID)
                        } label: {
                            Image(systemName: "clock.badge.checkmark")
                        }
                        .disabled(appLock.isLocked || profile == nil)
                        .accessibilityLabel("Open Cron and Webhook Ops Console")
                        .accessibilityIdentifier("inbox.opsConsoleButton")
                    }

                    Button("Done", action: onDismiss)
                        .fontWeight(.semibold)
                        .pocketPointerEffect(.highlight, in: Capsule())
                        .accessibilityIdentifier("inbox.doneButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("inbox.sheet")
        .task(id: profile?.id) {
            guard !appLock.isLocked else { return }
            await inboxStore.refresh(for: profile, activeHostID: activeHostID)
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                inboxStore.setLocked(true)
                onDismiss()
            }
        }
    }

    private var lockedPlaceholderView: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to view your Attention Inbox.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
    }

    private var inboxListView: some View {
        List {
            if let feedbackToast {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: feedbackIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                            .foregroundStyle(feedbackIsError ? PocketTheme.danger : PocketTheme.ok)
                        Text(feedbackToast)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.text)
                        Spacer()
                        Button {
                            self.feedbackToast = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .buttonStyle(.plain)
                        .pocketPointerEffect(.highlight, in: Circle())
                    }
                }
                .accessibilityIdentifier("inbox.feedbackBanner")
            }

            if let errorMessage = inboxStore.errorMessage {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .foregroundStyle(PocketTheme.danger)
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.danger)
                    }
                }
                .accessibilityIdentifier("inbox.errorBanner")
            }

            if inboxStore.isLoading && inboxStore.isEmpty && inboxStore.lastRefreshedAt == nil {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Loading approvals, CI builds, and digest…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .padding(.vertical, 8)
                }
            } else if inboxStore.isEmpty && inboxStore.errorMessage == nil {
                if inboxStore.partialWarnings.isEmpty {
                    Section {
                        VStack(spacing: 10) {
                            Image(systemName: "checkmark.seal.fill")
                                .font(.system(size: 34))
                                .foregroundStyle(PocketTheme.ok)
                            Text("All clear")
                                .font(.headline)
                                .foregroundStyle(PocketTheme.text)
                            Text("No blocking approvals, failed CI builds, due reviews, or unchecked digest items right now. Pull down to refresh.")
                                .font(.footnote)
                                .foregroundStyle(PocketTheme.textDim)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 18)
                    }
                    .accessibilityIdentifier("inbox.emptyState")
                } else {
                    Section {
                        VStack(spacing: 10) {
                            Image(systemName: "wifi.exclamationmark")
                                .font(.system(size: 32))
                                .foregroundStyle(PocketTheme.warn)
                            Text("Could not refresh inbox")
                                .font(.headline)
                                .foregroundStyle(PocketTheme.text)
                            Text("The server could not be reached. Pull down to retry once connected.")
                                .font(.footnote)
                                .foregroundStyle(PocketTheme.textDim)
                                .multilineTextAlignment(.center)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 18)
                    }
                    .accessibilityIdentifier("inbox.offlineState")
                }
            }

            if !inboxStore.browserHelps.isEmpty {
                browserHelpsSection
            }

            if !inboxStore.approvals.isEmpty {
                approvalsSection
            }

            if !inboxStore.ciFailures.isEmpty {
                ciFailuresSection
            }

            if !inboxStore.dueReviews.isEmpty {
                dueReviewsSection
            }

            if let digest = inboxStore.digest, !digest.items.isEmpty {
                digestSection(digest)
            }

            if !inboxStore.partialWarnings.isEmpty {
                Section {
                    ForEach(inboxStore.partialWarnings, id: \.self) { warning in
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.warn)
                                .padding(.top, 1)
                            Text(warning)
                                .font(.caption)
                                .foregroundStyle(PocketTheme.text)
                        }
                    }
                } header: {
                    Text("Partial Load Warnings")
                }
                .accessibilityIdentifier("inbox.partialWarningsSection")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .refreshable {
            guard !appLock.isLocked else { return }
            await inboxStore.refresh(for: profile, activeHostID: activeHostID)
        }
    }

    // MARK: - Section 0: Shared Browser Human-Help Handoffs (PA-400)

    private var browserHelpsSection: some View {
        Section {
            ForEach(inboxStore.browserHelps) { item in
                VStack(alignment: .leading, spacing: 8) {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "globe.badge.chevron.backward")
                            .font(.title3)
                            .foregroundStyle(PocketTheme.warn)
                            .padding(.top, 1)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(item.chatTitle)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PocketTheme.text)
                                    .lineLimit(1)
                                if let profile,
                                   let badge = HostColorTagResolver.resolveBadge(
                                       for: profile,
                                       hostID: item.hostID,
                                       hostLabel: item.hostLabel
                                   ) {
                                    HostColorBadgePill(badge: badge, compact: true)
                                } else if let hostLabel = item.hostLabel, !hostLabel.isEmpty {
                                    Text(hostLabel)
                                        .font(.caption2.weight(.medium))
                                        .foregroundStyle(PocketTheme.textDim)
                                }
                            }
                            Text(item.reason)
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 4)
                    }

                    HStack(spacing: 8) {
                        if let onOpenBrowser {
                            Button {
                                guard AppLockPolicy.allowsNativeBrowserPresentation(isLocked: appLock.isLocked) else { return }
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                onOpenBrowser(item.openRequest)
                            } label: {
                                Label("Take Over Browser", systemImage: "hand.tap.fill")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(PocketTheme.accent, in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .disabled(appLock.isLocked)
                            .accessibilityIdentifier("inbox.browserHelp.takeOver.\(item.browserID)")
                        }

                        Button {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onDismiss()
                            onOpenRoute(item.route)
                        } label: {
                            Label("Full Web View", systemImage: "safari")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(PocketTheme.elevated, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(appLock.isLocked)
                        .accessibilityIdentifier("inbox.browserHelp.fullWeb.\(item.browserID)")
                    }
                }
                .padding(.vertical, 4)
                .accessibilityIdentifier("inbox.browserHelp.row.\(item.browserID)")
            }
        } header: {
            HStack {
                Label("Shared Browser Help Needed", systemImage: "globe")
                    .foregroundStyle(PocketTheme.warn)
                Spacer()
                Text("\(inboxStore.browserHelps.count)")
                    .font(.caption2.weight(.bold).monospacedDigit())
                    .foregroundStyle(PocketTheme.warn)
            }
        }
        .accessibilityIdentifier("inbox.browserHelpsSection")
    }

    // MARK: - Section 1: Pending Tool Approvals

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
                            .tint(PocketTheme.ok)
                            .accessibilityIdentifier("inbox.approval.allow.\(item.id)")
                        }
                    }
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        if item.canSwipeDecide {
                            Button(role: .destructive) {
                                handleApprovalDecision(item, decision: .deny)
                            } label: {
                                Label("Deny", systemImage: "xmark.circle.fill")
                            }
                            .tint(PocketTheme.danger)
                            .accessibilityIdentifier("inbox.approval.deny.\(item.id)")
                        }
                    }
            }
        } header: {
            HStack {
                Label("Pending Tool Approvals", systemImage: "hand.raised.fill")
                    .foregroundStyle(PocketTheme.danger)
                Spacer()
                Text("\(inboxStore.approvals.count)")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(PocketTheme.danger.opacity(0.14), in: Capsule())
                    .foregroundStyle(PocketTheme.danger)
            }
        } footer: {
            Text("Swipe right to Allow or left to Deny, or tap a row to inspect the full session. Approvals never auto-approve or time out.")
        }
        .accessibilityIdentifier("inbox.approvalsSection")
    }

    private func approvalRow(_ item: AttentionApprovalItem) -> some View {
        let isBusy = inboxStore.inFlightApprovalIDs.contains(item.id)
        return Button {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            onOpenRoute(item.route)
            onDismiss()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: item.agentKind == .coding ? "cpu.fill" : "sparkles")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(PocketTheme.danger)
                    .frame(width: 28, height: 28)
                    .background(PocketTheme.danger.opacity(0.12), in: Circle())

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(item.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)
                        if let badge = HostColorTagResolver.resolveBadge(
                            for: profile,
                            hostID: item.hostID,
                            hostLabel: item.hostLabel
                        ) {
                            HostColorBadgePill(badge: badge, compact: true)
                        } else if let hostLabel = item.hostLabel, !hostLabel.isEmpty {
                            Text(hostLabel)
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(PocketTheme.elevated, in: Capsule())
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }

                    Text(
                        item.canSwipeDecide
                            ? (item.pendingCount > 1
                                ? "\(item.agentKind.shortLabel) · \(item.pendingCount) pending · Tap to inspect or swipe"
                                : "\(item.agentKind.shortLabel) · Tap to inspect tool details · Swipe Allow/Deny")
                            : "\(item.agentKind.shortLabel) · Tap to answer in session"
                    )
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .lineLimit(1)
                }

                Spacer(minLength: 4)

                if item.agentKind == .coding, let onOpenDiffViewer {
                    Button {
                        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenDiffViewer(DiffViewerOpenRequest(
                            sessionId: item.sessionID,
                            hostId: item.hostID,
                            kind: .session,
                            initialTab: .diff
                        ))
                    } label: {
                        Image(systemName: "doc.text.magnifyingglass")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(6)
                            .background(PocketTheme.accent.opacity(0.12), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy || appLock.isLocked)
                    .accessibilityLabel("Review git diff for \(item.title)")
                    .accessibilityIdentifier("inbox.approvalDiff.\(item.sessionID)")
                }

                if isBusy {
                    ProgressView()
                        .controlSize(.small)
                } else {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .disabled(isBusy || appLock.isLocked)
        .accessibilityIdentifier("inbox.approvalRow.\(item.sessionID)")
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
                        .tint(PocketTheme.textDim)
                        .accessibilityIdentifier("inbox.ci.swipeDismiss.\(item.watchID)")
                    }
            }
        } header: {
            HStack(spacing: 8) {
                Label("Failed CI Builds", systemImage: "xmark.octagon.fill")
                    .foregroundStyle(PocketTheme.warn)
                Spacer()
                Text("\(inboxStore.ciFailures.count)")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(PocketTheme.warn.opacity(0.14), in: Capsule())
                    .foregroundStyle(PocketTheme.warn)
                Button {
                    handleClearAllCIFailures()
                } label: {
                    if inboxStore.isClearingAllCIFailures {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Text("Clear all")
                            .font(.caption.weight(.semibold))
                    }
                }
                .buttonStyle(.plain)
                .foregroundStyle(PocketTheme.accent)
                .disabled(appLock.isLocked || inboxStore.isClearingAllCIFailures || !inboxStore.inFlightDismissCIIDs.isEmpty)
                .accessibilityIdentifier("inbox.ci.clearAll")
            }
        }
        .accessibilityIdentifier("inbox.ciSection")
    }

    private func ciFailureRow(_ item: AttentionCIFailureItem) -> some View {
        let isDismissing = inboxStore.inFlightDismissCIIDs.contains(item.id) || inboxStore.isClearingAllCIFailures
        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(PocketTheme.danger)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(item.repoName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                            .lineLimit(1)
                        if let buildKey = item.buildKey, !buildKey.isEmpty {
                            Text(buildKey)
                                .font(.caption2.monospaced().weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(PocketTheme.danger.opacity(0.12), in: Capsule())
                                .foregroundStyle(PocketTheme.danger)
                        }
                        if let hostLabel = item.hostLabel, !hostLabel.isEmpty {
                            Text(hostLabel)
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(PocketTheme.elevated, in: Capsule())
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }

                    Text("\(item.branch) · \(item.chatTitle)")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                Button {
                    handleDismissCIFailure(item)
                } label: {
                    if isDismissing {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: "xmark")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                            .padding(6)
                            .background(PocketTheme.elevated, in: Circle())
                    }
                }
                .buttonStyle(.plain)
                .disabled(appLock.isLocked || isDismissing)
                .accessibilityLabel("Dismiss failed CI build \(item.repoName)")
                .accessibilityIdentifier("inbox.ci.dismiss.\(item.watchID)")
            }

            HStack(spacing: 8) {
                switch item.sendState {
                case .idle:
                    Button {
                        handleSendCIFailure(item)
                    } label: {
                        Label("Send failure to agent", systemImage: "paperplane.fill")
                            .font(.caption.weight(.semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .tint(PocketTheme.accent)
                    .pocketPointerEffect(.lift, in: Capsule())
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("inbox.ci.sendFailure.\(item.watchID)")

                case .sending:
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.mini)
                        Text("Sending logs…")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }

                case .sent(let delivery, let targetRoute):
                    Button {
                        guard !appLock.isLocked else { return }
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
                    .controlSize(.small)
                    .tint(PocketTheme.ok)

                case .failed(let message):
                    VStack(alignment: .leading, spacing: 4) {
                        Text(message)
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.danger)
                        Button("Retry Send") {
                            handleSendCIFailure(item)
                        }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }

                Spacer(minLength: 4)

                if let onOpenCiLogViewer {
                    Button {
                        guard AppLockPolicy.allowsCiLogViewerPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenCiLogViewer(CiLogViewerRequest(
                            watchID: item.watchID,
                            hostID: item.hostID,
                            hostLabel: item.hostLabel,
                            repoName: item.repoName,
                            branch: item.branch,
                            buildKey: item.buildKey,
                            state: .failed,
                            chatRoute: item.chatRoute,
                            sessionID: item.sessionID,
                            chatID: item.chatID
                        ))
                    } label: {
                        Label("Logs", systemImage: "doc.plaintext")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(PocketTheme.danger)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("inbox.ci.viewLogs.\(item.watchID)")
                }

                if let sessionID = item.sessionID, !sessionID.isEmpty, let onOpenDiffViewer {
                    Button {
                        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenDiffViewer(DiffViewerOpenRequest(
                            sessionId: sessionID,
                            hostId: item.hostID,
                            kind: .session,
                            initialTab: .diff
                        ))
                    } label: {
                        Label("Diff", systemImage: "doc.text.magnifyingglass")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .tint(PocketTheme.accent)
                    .pocketPointerEffect(.highlight, in: Capsule())
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("inbox.ci.reviewDiff.\(item.watchID)")
                }

                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenRoute(item.chatRoute)
                    onDismiss()
                } label: {
                    Text("Open session")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .tint(PocketTheme.text)
                .pocketPointerEffect(.highlight, in: Capsule())
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("inbox.ci.openSession.\(item.watchID)")
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: - Section 3A: Due Learning Path Reviews

    private var dueReviewsSection: some View {
        Section {
            if let first = inboxStore.dueReviews.first, let onStartFlashcardStudy {
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onStartFlashcardStudy(first.vaultID, first.vaultName, first.hostID, nil)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "rectangle.stack.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.white)
                            .frame(width: 28, height: 28)
                            .background(PocketTheme.accent, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Study \(inboxStore.dueReviews.count) Due Flashcard\(inboxStore.dueReviews.count == 1 ? "" : "s")")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                            Text("120 Hz swipeable recall deck · \(first.vaultName)")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        Spacer()
                        Image(systemName: "play.fill")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(PocketTheme.accent)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("inbox.studyFlashcardsButton")
            }

            ForEach(inboxStore.dueReviews) { review in
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    if let onStartFlashcardStudy {
                        onStartFlashcardStudy(review.vaultID, review.vaultName, review.hostID, review.path)
                    } else {
                        onOpenRoute(review.route)
                        onDismiss()
                    }
                } label: {
                    HStack(spacing: 10) {
                        Text("L\(review.mastery)")
                            .font(.caption2.monospaced().weight(.bold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 4)
                            .background(PocketTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))
                            .foregroundStyle(PocketTheme.accent)

                        VStack(alignment: .leading, spacing: 2) {
                            Text(review.title)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(PocketTheme.text)
                                .lineLimit(2)
                            HStack(spacing: 6) {
                                Text(review.trackTitle)
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.textDim)
                                    .lineLimit(1)
                                Text("·")
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.textDim)
                                Text(review.overdueDays > 0 ? "\(review.overdueDays)d overdue" : "Due today")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(review.overdueDays > 0 ? PocketTheme.warn : PocketTheme.accent)
                            }
                        }

                        Spacer()

                        Button {
                            guard !appLock.isLocked else { return }
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            onOpenRoute(review.route)
                            onDismiss()
                        } label: {
                            Image(systemName: "safari")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PocketTheme.textDim)
                                .padding(6)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Open \(review.title) in WebView")
                        .accessibilityIdentifier("inbox.reviewOpenWeb.\(review.path)")
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .disabled(appLock.isLocked)
                .accessibilityIdentifier("inbox.reviewRow.\(review.path)")
            }
        } header: {
            HStack {
                Label("Due Learning Reviews", systemImage: "book.pages.fill")
                    .foregroundStyle(PocketTheme.accent)
                Spacer()
                Text("\(inboxStore.dueReviews.count)")
                    .font(.caption.weight(.bold).monospacedDigit())
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(PocketTheme.accent.opacity(0.14), in: Capsule())
                    .foregroundStyle(PocketTheme.accent)
            }
        }
        .accessibilityIdentifier("inbox.reviewsSection")
    }

    // MARK: - Section 3B: Knowledge Studio Daily Digest Triage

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
                                    .frame(width: 22, height: 22)
                            } else {
                                Image(systemName: item.checked ? "checkmark.square.fill" : "square")
                                    .font(.system(size: 19, weight: .semibold))
                                    .foregroundStyle(item.checked ? PocketTheme.ok : PocketTheme.textDim)
                            }
                        }
                        .padding(.top, 1)

                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.label)
                                .font(.subheadline)
                                .foregroundStyle(item.checked ? PocketTheme.textDim : PocketTheme.text)
                                .strikethrough(item.checked, color: PocketTheme.textDim)
                                .multilineTextAlignment(.leading)

                            if let section = item.section, !section.isEmpty {
                                Text(section)
                                    .font(.caption2.weight(.medium))
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1.5)
                                    .background(PocketTheme.elevated, in: Capsule())
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                        }

                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .disabled(appLock.isLocked || !inboxStore.inFlightDigestLines.isEmpty)
                .accessibilityLabel(item.label)
                .accessibilityValue(item.checked ? "Checked" : "Unchecked")
                .accessibilityIdentifier("inbox.digest.checkbox.\(item.line)")
            }

            Button {
                guard !appLock.isLocked else { return }
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onOpenRoute(digest.route)
                onDismiss()
            } label: {
                HStack {
                    Label("Open \(digest.path)", systemImage: "doc.text")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(PocketTheme.accent)
                    Spacer()
                    Image(systemName: "arrow.up.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                }
            }
            .disabled(appLock.isLocked)
            .pocketPointerEffect(.highlight, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .accessibilityIdentifier("inbox.digest.openNoteButton")
        } header: {
            HStack {
                Label("Daily Digest Triage", systemImage: "checklist")
                    .foregroundStyle(PocketTheme.text)
                Spacer()
                Text("\(digest.checkedCount)/\(digest.items.count)")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(PocketTheme.textDim)
            }
        } footer: {
            Text("Tap items from \(digest.path) to check them off natively. Changes save directly to your vault note.")
        }
        .accessibilityIdentifier("inbox.digestSection")
    }

    // MARK: - Explicit Action Handlers

    private func handleApprovalDecision(
        _ item: AttentionApprovalItem,
        decision: AttentionApprovalDecision
    ) {
        guard !appLock.isLocked else { return }
        Task {
            let outcome = await inboxStore.resolveApproval(
                itemID: item.id,
                decision: decision,
                explicitUserAction: true,
                profile: profile
            )
            switch outcome {
            case .resolved(let approvalID, let resolvedDecision):
                HapticsManager.shared.trigger(
                    resolvedDecision == .allow ? .success : .warning,
                    isLocked: appLock.isLocked
                )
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
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                showFeedback("Approval was already resolved.", isError: false)
                onInboxWebEvent(AttentionInboxWebEventPayload(
                    kind: .approvalResolved,
                    approvalId: approvalID,
                    hostId: item.hostID
                ))
            case .requiresInApp(let route):
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                onOpenRoute(route)
                onDismiss()
            case .deniedWhileLocked, .staleGeneration, .requiresExplicitUserAction, .notPending:
                break
            case .needsReauth:
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showFeedback("Sign in required to respond to approvals.", isError: true)
            case .failed(let message):
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showFeedback(message, isError: true)
            }
        }
    }

    private func handleSendCIFailure(_ item: AttentionCIFailureItem) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        Task {
            let outcome = await inboxStore.sendCIFailure(itemID: item.id, profile: profile)
            switch outcome {
            case .sent(let watchID, let delivery, _):
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                showFeedback(
                    delivery == "queued"
                        ? "CI failure queued for agent."
                        : "CI failure sent to agent.",
                    isError: false
                )
                onInboxWebEvent(AttentionInboxWebEventPayload(
                    kind: .ciFailureSent,
                    watchId: watchID,
                    hostId: item.hostID
                ))
            case .notFound:
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                showFeedback("CI build watch is no longer active.", isError: true)
            case .needsReauth:
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showFeedback("Sign in required to send CI failure logs.", isError: true)
            case .failed(let message):
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showFeedback(message, isError: true)
            case .deniedWhileLocked, .staleGeneration:
                break
            }
        }
    }

    private func handleDismissCIFailure(_ item: AttentionCIFailureItem) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        Task {
            let outcome = await inboxStore.dismissCIFailure(itemID: item.id, profile: profile)
            switch outcome {
            case .marked:
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                showFeedback("Marked CI build as seen.", isError: false)
                onInboxWebEvent(AttentionInboxWebEventPayload(
                    kind: .ciFailuresSeen,
                    watchId: item.watchID,
                    hostId: item.hostID
                ))
            case .needsReauth:
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showFeedback("Sign in required to dismiss CI builds.", isError: true)
            case .failed(let message):
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showFeedback(message, isError: true)
            case .deniedWhileLocked, .staleGeneration:
                break
            }
        }
    }

    private func handleClearAllCIFailures() {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        Task {
            let outcome = await inboxStore.clearAllCIFailures(profile: profile)
            switch outcome {
            case .marked:
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                showFeedback("Cleared failed CI builds.", isError: false)
                onInboxWebEvent(AttentionInboxWebEventPayload(kind: .ciFailuresSeen))
            case .needsReauth:
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showFeedback("Sign in required to dismiss CI builds.", isError: true)
            case .failed(let message):
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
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
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        Task {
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
                HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                showFeedback("Digest changed on disk — reloaded latest version.", isError: false)
            case .needsReauth:
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
                showFeedback("Sign in required to update digest.", isError: true)
            case .failed(let message):
                HapticsManager.shared.trigger(.error, isLocked: appLock.isLocked)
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
