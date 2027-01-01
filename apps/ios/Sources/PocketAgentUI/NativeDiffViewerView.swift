#if canImport(UIKit)
import Combine
import Foundation
import PocketAgentCore
import SwiftUI
import UIKit

/// Strictly in-memory store backing `NativeDiffViewerView` (PA-362).
///
/// Never persists diff text, file paths, or artifact lists to disk, `UserDefaults`,
/// App Group, CoreSpotlight, or logs. Clears immediately on dismiss, App Lock,
/// logout, server switch, or server deletion.
@MainActor
public final class NativeDiffViewerStore: ObservableObject {
    @Published public private(set) var document: GitDiffDocument = .empty
    @Published public private(set) var cwd: String = ""
    @Published public private(set) var statusText: String = ""
    @Published public private(set) var artifacts: [DiffViewerArtifactItem] = []
    @Published public private(set) var artifactsSupported = false
    @Published public private(set) var isLoadingDiff = false
    @Published public private(set) var isLoadingArtifacts = false
    @Published public private(set) var diffError: String?
    @Published public private(set) var artifactsError: String?

    private let service: DiffViewerService
    private let cache = DiffViewerMemoryCache()
    private var generation: UInt64 = 0

    public init(service: DiffViewerService) {
        self.service = service
    }

    public func clearAll() {
        generation &+= 1
        cache.clearAll()
        document = .empty
        cwd = ""
        statusText = ""
        artifacts = []
        artifactsSupported = false
        isLoadingDiff = false
        isLoadingArtifacts = false
        diffError = nil
        artifactsError = nil
    }

    public var cachedEntryCount: Int {
        cache.count
    }

    public func load(
        profile: ServerProfile?,
        request: DiffViewerOpenRequest,
        isLocked: Bool,
        forceRefresh: Bool = false
    ) async {
        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            diffError = DiffViewerClientError.notConfigured.errorDescription
            return
        }

        let cacheKey = cache.key(profileID: profile.id, request: request)
        if !forceRefresh, let cached = cache.get(forKey: cacheKey) {
            document = cached.document
            cwd = cached.cwd
            statusText = cached.statusText
            artifacts = cached.artifacts
            artifactsSupported = cached.artifactsSupported
            diffError = nil
            artifactsError = nil
            return
        }

        generation &+= 1
        let capturedGen = generation
        let shouldLoadDiff = request.kind == .session
        isLoadingDiff = shouldLoadDiff
        isLoadingArtifacts = true
        diffError = nil
        artifactsError = nil

        async let diffTask: Result<SessionDiffResponseDTO, Error>? = shouldLoadDiff
            ? await captureResult {
                try await self.service.fetchDiff(profile: profile, request: request, maxChars: 120_000)
            }
            : nil

        async let artifactsTask: Result<(supported: Bool, items: [DiffViewerArtifactItem]), Error> = captureResult {
            try await self.service.fetchArtifacts(profile: profile, request: request)
        }

        let diffOutcome = await diffTask
        let artifactsOutcome = await artifactsTask

        guard generation == capturedGen else { return }

        var parsedDoc = GitDiffDocument.empty
        var resolvedCwd = ""
        var resolvedStatus = ""
        var diffSucceeded = !shouldLoadDiff

        if let diffOutcome {
            switch diffOutcome {
            case .success(let dto):
                resolvedCwd = dto.cwd
                resolvedStatus = dto.status
                parsedDoc = GitDiffParser.parse(
                    dto.diff,
                    statusFiles: dto.files,
                    serverTruncated: dto.truncated
                )
                diffSucceeded = true
                diffError = nil
            case .failure(let error):
                parsedDoc = .empty
                diffError = error.localizedDescription
            }
        }

        var loadedArtifacts: [DiffViewerArtifactItem] = []
        var loadedSupported = false
        var artifactsSucceeded = false

        switch artifactsOutcome {
        case .success(let res):
            loadedSupported = res.supported
            loadedArtifacts = res.items
            artifactsSucceeded = true
            artifactsError = nil
        case .failure(let error):
            artifactsError = error.localizedDescription
        }

        document = parsedDoc
        cwd = resolvedCwd
        statusText = resolvedStatus
        artifacts = loadedArtifacts
        artifactsSupported = loadedSupported
        isLoadingDiff = false
        isLoadingArtifacts = false

        if diffSucceeded || artifactsSucceeded {
            cache.set(
                DiffViewerCacheEntry(
                    cwd: resolvedCwd,
                    statusText: resolvedStatus,
                    document: parsedDoc,
                    artifacts: loadedArtifacts,
                    artifactsSupported: loadedSupported
                ),
                forKey: cacheKey
            )
        }
    }

    private func captureResult<T: Sendable>(
        _ operation: @Sendable () async throws -> T
    ) async -> Result<T, Error> {
        do {
            return .success(try await operation())
        } catch {
            return .failure(error)
        }
    }
}

/// Native SwiftUI Git Diff & Session Artifact Reviewer (PA-362).
///
/// - iPhone: unified diff with colored gutter line numbers, file jumper, and next/prev hunk.
/// - iPad: toggleable side-by-side diff view alongside unified mode.
/// - Line-level "Ask Agent about this line": pre-fills composer/PromptBox with `<file>:<line>`
///   + snippet — NEVER auto-sends.
/// - Artifacts tab: lists session/planner artifacts and opens them in native `QuickLookPresenter`.
/// - Strictly memory-only; clears on dismiss, App Lock, logout, server switch, or server delete.
public struct NativeDiffViewerView: View {
    private enum AskAgentFeedback: Equatable {
        case copied(String)
        case unavailable(String)
    }

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorScheme) private var colorScheme

    @ObservedObject public var diffStore: NativeDiffViewerStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    public let profile: ServerProfile?
    public let request: DiffViewerOpenRequest
    public let onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let isEmbeddedInInspector: Bool
    public let lockedTab: DiffViewerTab?
    public let externalRefreshToken: Int
    public let externalSelectedFilePath: String?
    public let externalSelectionToken: UInt64
    public let onDismiss: () -> Void

    @State private var activeTab: DiffViewerTab
    @State private var useSideBySide = false
    @State private var selectedLineID: String?
    @State private var currentHunkIndex = 0
    @State private var scrollTargetID: String?
    @State private var quickLookError: String?
    @State private var askAgentFeedback: AskAgentFeedback?
    @State private var activeQuickLookHandle: QuickLookPresentationHandle?
    @State private var presenterViewController: UIViewController?
    @State private var showingSummarySheet = false

    public init(
        diffStore: NativeDiffViewerStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        request: DiffViewerOpenRequest,
        onAskAgent: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
        onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        isEmbeddedInInspector: Bool = false,
        lockedTab: DiffViewerTab? = nil,
        externalRefreshToken: Int = 0,
        externalSelectedFilePath: String? = nil,
        externalSelectionToken: UInt64 = 0,
        onDismiss: @escaping () -> Void
    ) {
        self.diffStore = diffStore
        self.appLock = appLock
        self.profile = profile
        self.request = request
        self.onAskAgent = onAskAgent
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onShareRouteQR = onShareRouteQR
        self.isEmbeddedInInspector = isEmbeddedInInspector
        self.lockedTab = lockedTab
        self.externalRefreshToken = externalRefreshToken
        self.externalSelectedFilePath = externalSelectedFilePath
        self.externalSelectionToken = externalSelectionToken
        self.onDismiss = onDismiss
        _activeTab = State(initialValue: lockedTab ?? request.initialTab)
    }

    private var adaptiveSurfaceBg: Color {
        isEmbeddedInInspector ? Color(.systemBackground) : PocketTheme.background
    }

    private var adaptiveElevatedBg: Color {
        isEmbeddedInInspector ? Color(.secondarySystemBackground) : PocketTheme.elevated
    }

    private var adaptiveBorderColor: Color {
        isEmbeddedInInspector ? Color(.separator) : PocketTheme.border
    }

    private var adaptiveTextColor: Color {
        isEmbeddedInInspector ? .primary : PocketTheme.text
    }

    private var adaptiveDimColor: Color {
        isEmbeddedInInspector ? .secondary : PocketTheme.textDim
    }

    private var effectiveActiveTab: DiffViewerTab {
        lockedTab ?? activeTab
    }

    private var canUseSideBySide: Bool {
        !isEmbeddedInInspector && (horizontalSizeClass == .regular || UIDevice.current.userInterfaceIdiom == .pad)
    }

    private var effectiveSideBySide: Bool {
        canUseSideBySide && useSideBySide
    }

    private var hunkAnchors: [GitDiffHunkAnchor] {
        diffStore.document.hunkAnchors
    }

    public var body: some View {
        Group {
            if isEmbeddedInInspector {
                embeddedInspectorBody
            } else {
                NavigationStack {
                    mainDiffContent
                        .navigationTitle(effectiveActiveTab == .diff ? "Git Diff" : "Artifacts")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .topBarLeading) {
                                refreshButton
                            }

                            ToolbarItemGroup(placement: .topBarTrailing) {
                                if request.kind == .session, let onOpenFileBrowser {
                                    Button {
                                        guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appLock.isLocked) else { return }
                                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                        onOpenFileBrowser(FileBrowserOpenRequest(
                                            source: .session(
                                                sessionID: request.sessionId,
                                                hostID: request.hostId,
                                                title: "Workspace Files",
                                                cwd: diffStore.cwd.isEmpty ? nil : diffStore.cwd,
                                                transport: request.transport
                                            )
                                        ))
                                    } label: {
                                        Image(systemName: "folder")
                                    }
                                    .disabled(!AppLockPolicy.allowsFileBrowserPresentation(isLocked: appLock.isLocked))
                                    .pocketPointerEffect(.highlight, in: Circle())
                                    .accessibilityLabel("Browse workspace files")
                                    .accessibilityIdentifier("diffViewer.browseFilesButton")
                                }

                                if let onShareRouteQR,
                                   let profile,
                                   case .success(let qrPayload) = RouteHandoffQRBuilder.buildForDiff(
                                       profile: profile,
                                       request: request
                                   ) {
                                    Button {
                                        guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked) else { return }
                                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                        let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: request.hostId)
                                        onShareRouteQR(qrPayload, profile.name, badge)
                                    } label: {
                                        Image(systemName: "qrcode")
                                    }
                                    .disabled(!AppLockPolicy.allowsRouteHandoffQR(isLocked: appLock.isLocked))
                                    .pocketPointerEffect(.highlight, in: Circle())
                                    .accessibilityLabel("Share View as QR")
                                    .accessibilityIdentifier("diffViewer.shareRouteQRButton")
                                }

                                Button("Done") {
                                    cleanupAndDismiss()
                                }
                                .fontWeight(.semibold)
                                .pocketPointerEffect(.highlight, in: Capsule())
                                .accessibilityIdentifier("diffViewer.doneButton")
                            }
                        }
                }
            }
        }
        .preferredColorScheme(isEmbeddedInInspector ? nil : .light)
        .accessibilityIdentifier(isEmbeddedInInspector ? "diffViewer.embedded" : "diffViewer.sheet")
        .task(id: request.id) {
            guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else {
                cleanupAndDismiss()
                return
            }
            await diffStore.load(
                profile: profile,
                request: request,
                isLocked: appLock.isLocked,
                forceRefresh: true
            )
            jumpToRequestedFileIfPresent(externalSelectedFilePath ?? request.initialPath)
        }
        .onChange(of: externalSelectionToken) { _, _ in
            jumpToRequestedFileIfPresent(externalSelectedFilePath)
        }
        .onChange(of: externalRefreshToken) { _, newValue in
            guard newValue > 0, AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else {
                return
            }
            Task {
                await diffStore.load(
                    profile: profile,
                    request: request,
                    isLocked: appLock.isLocked,
                    forceRefresh: true
                )
                jumpToRequestedFileIfPresent(externalSelectedFilePath)
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                showingSummarySheet = false
                summaryManager.clearAll()
                cleanupAndDismiss()
            }
        }
        .onDisappear {
            showingSummarySheet = false
            summaryManager.clearAll()
            cancelActiveQuickLook()
            if !isEmbeddedInInspector {
                diffStore.clearAll()
            }
        }
        .sheet(
            isPresented: Binding(
                get: { showingSummarySheet && !appLock.isLocked },
                set: { showingSummarySheet = appLock.isLocked ? false : $0 }
            )
        ) {
            OnDeviceSummarySheet(
                manager: summaryManager,
                appLock: appLock,
                onDismiss: {
                    showingSummarySheet = false
                }
            )
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
    }

    private var embeddedInspectorBody: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text(effectiveActiveTab == .diff ? "Live Git Diff" : "Session Artifacts")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(adaptiveDimColor)
                if effectiveActiveTab == .diff && !diffStore.document.files.isEmpty {
                    Text("· \(diffStore.document.files.count) file\(diffStore.document.files.count == 1 ? "" : "s")")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(adaptiveDimColor)
                } else if effectiveActiveTab == .artifacts && !diffStore.artifacts.isEmpty {
                    Text("· \(diffStore.artifacts.count)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(adaptiveDimColor)
                }
                Spacer(minLength: 4)
                refreshButton
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(adaptiveSurfaceBg)
            .overlay(alignment: .bottom) {
                Rectangle().fill(adaptiveBorderColor).frame(height: 0.5)
            }

            mainDiffContent
        }
    }

    private var refreshButton: some View {
        Button {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
            Task {
                await diffStore.load(
                    profile: profile,
                    request: request,
                    isLocked: appLock.isLocked,
                    forceRefresh: true
                )
            }
        } label: {
            if diffStore.isLoadingDiff || diffStore.isLoadingArtifacts {
                ProgressView()
                    .controlSize(.small)
            } else {
                Image(systemName: "arrow.clockwise")
                    .font(.caption.weight(.semibold))
            }
        }
        .disabled(appLock.isLocked || diffStore.isLoadingDiff || diffStore.isLoadingArtifacts)
        .pocketPointerEffect(.highlight, in: Circle())
        .accessibilityLabel("Refresh diff and artifacts")
        .accessibilityIdentifier("diffViewer.refreshButton")
    }

    private var mainDiffContent: some View {
        Group {
            if appLock.isLocked {
                lockedPlaceholderView
            } else {
                VStack(spacing: 0) {
                    if request.kind == .session && lockedTab == nil {
                        tabBarStrip
                    }

                    switch effectiveActiveTab {
                    case .diff:
                        diffTabBody
                    case .artifacts:
                        artifactsTabBody
                    }
                }
            }
        }
        .background(adaptiveSurfaceBg.ignoresSafeArea())
        .background(
            DiffViewerPresenterBridge { controller in
                presenterViewController = controller
            }
            .frame(width: 1, height: 1)
            .allowsHitTesting(false)
        )
    }

    // MARK: - Top Tab Switcher

    private var tabBarStrip: some View {
        HStack(spacing: 10) {
            Picker("View", selection: $activeTab) {
                Text("Diff (\(diffStore.document.files.count))")
                    .tag(DiffViewerTab.diff)
                Text("Artifacts (\(diffStore.artifacts.count))")
                    .tag(DiffViewerTab.artifacts)
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("diffViewer.tabPicker")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PocketTheme.background)
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
    }

    // MARK: - Diff Tab

    private var diffTabBody: some View {
        VStack(spacing: 0) {
            if !diffStore.document.files.isEmpty {
                diffNavigationControlsBar
            }

            if let feedback = askAgentFeedback {
                askAgentFeedbackBanner(feedback)
            }

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if let diffError = diffStore.diffError {
                            bannerCard(
                                icon: "exclamationmark.triangle.fill",
                                tint: PocketTheme.danger,
                                message: diffError
                            )
                            .accessibilityIdentifier("diffViewer.errorBanner")
                        } else if diffStore.isLoadingDiff && diffStore.document.files.isEmpty {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Loading working-tree diff…")
                                    .font(.subheadline)
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                            .frame(maxWidth: .infinity, alignment: .center)
                            .padding(.vertical, 36)
                        } else if diffStore.document.files.isEmpty {
                            emptyDiffCard
                        } else {
                            diffSummaryHeader

                            if diffStore.document.isTruncated,
                               let reason = diffStore.document.truncationReason {
                                bannerCard(
                                    icon: "scissors",
                                    tint: PocketTheme.warn,
                                    message: reason
                                )
                                .accessibilityIdentifier("diffViewer.truncationBanner")
                            }

                            ForEach(diffStore.document.files) { file in
                                fileDiffCard(file)
                                    .id(file.id)
                            }
                        }
                    }
                    .padding(12)
                }
                .onChange(of: scrollTargetID) { _, target in
                    guard let target else { return }
                    withAnimation(.easeInOut(duration: 0.2)) {
                        proxy.scrollTo(target, anchor: .top)
                    }
                }
            }
        }
    }

    private var diffNavigationControlsBar: some View {
        HStack(spacing: 8) {
            Menu {
                ForEach(diffStore.document.files) { file in
                    Button {
                        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        scrollTargetID = file.id
                    } label: {
                        Text("[\(file.kind.badgeText)] \(file.displayPath) (+\(file.additions) -\(file.deletions))")
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "doc.text.magnifyingglass")
                        .font(.caption.weight(.semibold))
                    Text("Files (\(diffStore.document.files.count))")
                        .font(.caption.weight(.semibold))
                    Image(systemName: "chevron.down")
                        .font(.caption2.weight(.semibold))
                }
                .foregroundStyle(PocketTheme.text)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(PocketTheme.elevated, in: Capsule())
                .overlay(Capsule().stroke(PocketTheme.borderStrong, lineWidth: 0.5))
            }
            .pocketPointerEffect(.highlight, in: Capsule())
            .accessibilityIdentifier("diffViewer.fileJumperMenu")

            if !hunkAnchors.isEmpty {
                HStack(spacing: 2) {
                    Button {
                        stepHunk(by: -1)
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.caption.weight(.bold))
                            .frame(width: 28, height: 26)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(PocketTheme.text)
                    .accessibilityLabel("Previous hunk")
                    .accessibilityIdentifier("diffViewer.prevHunkButton")

                    Text("\(min(currentHunkIndex + 1, hunkAnchors.count))/\(hunkAnchors.count)")
                        .font(.caption2.monospacedDigit().weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                        .padding(.horizontal, 4)

                    Button {
                        stepHunk(by: 1)
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.caption.weight(.bold))
                            .frame(width: 28, height: 26)
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(PocketTheme.text)
                    .accessibilityLabel("Next hunk")
                    .accessibilityIdentifier("diffViewer.nextHunkButton")
                }
                .padding(.horizontal, 4)
                .background(PocketTheme.elevated, in: Capsule())
                .overlay(Capsule().stroke(PocketTheme.borderStrong, lineWidth: 0.5))
            }

            Spacer(minLength: 4)

            if summaryManager.shouldShowAction(isLocked: appLock.isLocked) && !diffStore.document.files.isEmpty {
                Button {
                    let formatted = OnDeviceSummaryPolicy.formatGitDiffForSummary(document: diffStore.document)
                    guard summaryManager.summarize(
                        rawText: formatted,
                        kind: .gitDiff,
                        sourceTitle: "\(diffStore.document.files.count) changed file\(diffStore.document.files.count == 1 ? "" : "s")",
                        isLocked: appLock.isLocked
                    ) else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    showingSummarySheet = true
                } label: {
                    Label("Summarize", systemImage: "sparkles")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: Capsule())
                .accessibilityLabel("Summarize Git diff on device")
                .accessibilityIdentifier("diffViewer.summarizeDiffButton")
            }

            if canUseSideBySide {
                Button {
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    useSideBySide.toggle()
                } label: {
                    Label(
                        useSideBySide ? "Split" : "Unified",
                        systemImage: useSideBySide ? "rectangle.split.2x1" : "rectangle.split.1x2"
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(useSideBySide ? Color.white : PocketTheme.text)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        useSideBySide ? PocketTheme.accent : PocketTheme.elevated,
                        in: Capsule()
                    )
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: Capsule())
                .accessibilityLabel(useSideBySide ? "Switch to unified diff" : "Switch to side-by-side diff")
                .accessibilityIdentifier("diffViewer.layoutModeToggle")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(adaptiveSurfaceBg)
        .overlay(alignment: .bottom) {
            Rectangle().fill(adaptiveBorderColor).frame(height: 0.5)
        }
    }

    private var diffSummaryHeader: some View {
        HStack(spacing: 10) {
            Text("\(diffStore.document.files.count) file\(diffStore.document.files.count == 1 ? "" : "s")")
                .font(.caption.weight(.semibold))
                .foregroundStyle(adaptiveTextColor)
            Text("+\(diffStore.document.totalAdditions)")
                .font(.caption.monospacedDigit().weight(.bold))
                .foregroundStyle(PocketTheme.ok)
            Text("-\(diffStore.document.totalDeletions)")
                .font(.caption.monospacedDigit().weight(.bold))
                .foregroundStyle(PocketTheme.danger)
            Spacer()
            Text("Tap any line to ask agent")
                .font(.caption2)
                .foregroundStyle(adaptiveDimColor)
        }
        .padding(.horizontal, 4)
        .accessibilityIdentifier("diffViewer.summaryBar")
    }

    private func fileDiffCard(_ file: GitDiffFile) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(file.kind.badgeText)
                    .font(.caption2.monospaced().weight(.bold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(badgeColor(for: file.kind).opacity(0.16), in: RoundedRectangle(cornerRadius: 5))
                    .foregroundStyle(badgeColor(for: file.kind))

                Text(file.displayPath)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(adaptiveTextColor)
                    .lineLimit(2)
                    .textSelection(.enabled)

                Spacer(minLength: 4)

                if request.kind == .session,
                   !file.isBinary,
                   file.kind != .deleted,
                   let onOpenFileBrowser {
                    Button {
                        guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appLock.isLocked) else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        onOpenFileBrowser(FileBrowserOpenRequest(
                            source: .session(
                                sessionID: request.sessionId,
                                hostID: request.hostId,
                                title: "Workspace Files",
                                cwd: diffStore.cwd.isEmpty ? nil : diffStore.cwd,
                                transport: request.transport
                            ),
                            initialPath: file.newPath
                        ))
                    } label: {
                        Image(systemName: "doc.text")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(appLock.isLocked)
                    .accessibilityLabel("Open \(file.newPath) in Code Reader")
                    .accessibilityIdentifier("diffViewer.openFile.\(file.newPath)")
                }

                if !file.isBinary && file.kind != .untracked {
                    HStack(spacing: 5) {
                        if file.additions > 0 {
                            Text("+\(file.additions)")
                                .font(.caption2.monospacedDigit().weight(.bold))
                                .foregroundStyle(PocketTheme.ok)
                        }
                        if file.deletions > 0 {
                            Text("-\(file.deletions)")
                                .font(.caption2.monospacedDigit().weight(.bold))
                                .foregroundStyle(PocketTheme.danger)
                        }
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(PocketTheme.elevated)

            Divider()

            if file.isBinary {
                HStack(spacing: 8) {
                    Image(systemName: "doc.zipper")
                        .foregroundStyle(PocketTheme.textDim)
                    Text("Binary file changed — text preview unavailable.")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(12)
            } else if file.kind == .untracked && file.hunks.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "doc.badge.plus")
                        .foregroundStyle(PocketTheme.accent)
                    Text("Untracked file (not staged or committed in HEAD).")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(12)
            } else if file.hunks.isEmpty {
                Text("Mode or metadata change only.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                    .padding(12)
            } else {
                ForEach(file.hunks) { hunk in
                    hunkSection(file: file, hunk: hunk)
                        .id(hunk.id)
                }
            }

            if file.truncatedLines {
                Text("Remaining lines in this file were truncated for display performance.")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.warn)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
            }
        }
        .background(adaptiveSurfaceBg)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(adaptiveBorderColor, lineWidth: 1)
        )
    }

    private func hunkSection(file: GitDiffFile, hunk: GitDiffHunk) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(hunk.header)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(PocketTheme.accent)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(PocketTheme.accent.opacity(0.07))

            if effectiveSideBySide {
                sideBySideHunkView(file: file, hunk: hunk)
            } else {
                unifiedHunkView(file: file, hunk: hunk)
            }
        }
    }

    private func unifiedHunkView(file: GitDiffFile, hunk: GitDiffHunk) -> some View {
        ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(hunk.lines) { line in
                    unifiedDiffLineRow(file: file, line: line)
                }
            }
            .frame(minWidth: 340, alignment: .leading)
        }
    }

    private func unifiedDiffLineRow(file: GitDiffFile, line: GitDiffLine) -> some View {
        let isSelected = selectedLineID == line.id
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text(line.oldLineNumber.map(String.init) ?? "")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(gutterTextColor(for: line.kind))
                    .frame(width: 36, alignment: .trailing)
                    .padding(.trailing, 4)

                Text(line.newLineNumber.map(String.init) ?? "")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(gutterTextColor(for: line.kind))
                    .frame(width: 36, alignment: .trailing)
                    .padding(.trailing, 6)

                Text(line.prefixSymbol)
                    .font(.system(size: 12, weight: .bold, design: .monospaced))
                    .foregroundStyle(gutterTextColor(for: line.kind))
                    .frame(width: 14, alignment: .center)

                Text(line.text.isEmpty ? " " : line.text)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(adaptiveTextColor)
                    .fixedSize(horizontal: true, vertical: false)

                Spacer(minLength: 12)
            }
            .padding(.vertical, 2)
            .background(isSelected ? PocketTheme.accent.opacity(0.14) : lineBackgroundColor(for: line.kind))
            .contentShape(Rectangle())
            .onTapGesture {
                guard line.kind != .noNewline else { return }
                HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                selectedLineID = isSelected ? nil : line.id
            }
            .contextMenu {
                if line.kind != .noNewline {
                    Button {
                        triggerAskAgent(file: file, line: line)
                    } label: {
                        Label(
                            request.transport == .terminal
                                ? "Insert reference in terminal"
                                : "Ask Agent about this line",
                            systemImage: request.transport == .terminal ? "terminal" : "sparkles"
                        )
                    }
                    Button {
                        copyAskAgentReference(file: file, line: line)
                    } label: {
                        Label("Copy reference for Agent", systemImage: "doc.on.clipboard")
                    }
                }
                Button {
                    UIPasteboard.general.string = line.text
                } label: {
                    Label("Copy line", systemImage: "doc.on.doc")
                }
            }

            if isSelected && line.kind != .noNewline {
                askAgentInlineBar(file: file, line: line)
            }
        }
    }

    private func sideBySideHunkView(file: GitDiffFile, hunk: GitDiffHunk) -> some View {
        let rows = hunk.buildSideBySideRows()
        return VStack(spacing: 0) {
            ForEach(rows) { row in
                HStack(alignment: .top, spacing: 0) {
                    sideBySideCell(file: file, line: row.left, isLeft: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Rectangle()
                        .fill(PocketTheme.border)
                        .frame(width: 0.75)
                    sideBySideCell(file: file, line: row.right, isLeft: false)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    @ViewBuilder
    private func sideBySideCell(file: GitDiffFile, line: GitDiffLine?, isLeft: Bool) -> some View {
        if let line {
            let cellKey = "\(line.id):\(isLeft ? "L" : "R")"
            let isSelected = selectedLineID == cellKey
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text((isLeft ? line.oldLineNumber : line.newLineNumber).map(String.init) ?? "")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(gutterTextColor(for: line.kind))
                        .frame(width: 34, alignment: .trailing)

                    Text(line.prefixSymbol)
                        .font(.system(size: 11.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(gutterTextColor(for: line.kind))
                        .frame(width: 12)

                    Text(line.text.isEmpty ? " " : line.text)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 4)
                .padding(.vertical, 2)
                .background(isSelected ? PocketTheme.accent.opacity(0.14) : lineBackgroundColor(for: line.kind))
                .contentShape(Rectangle())
                .onTapGesture {
                    guard line.kind != .noNewline else { return }
                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                    selectedLineID = isSelected ? nil : cellKey
                }
                .contextMenu {
                    if line.kind != .noNewline {
                        Button {
                            triggerAskAgent(file: file, line: line)
                        } label: {
                            Label(
                                request.transport == .terminal
                                    ? "Insert reference in terminal"
                                    : "Ask Agent about this line",
                                systemImage: request.transport == .terminal ? "terminal" : "sparkles"
                            )
                        }
                        Button {
                            copyAskAgentReference(file: file, line: line)
                        } label: {
                            Label("Copy reference for Agent", systemImage: "doc.on.clipboard")
                        }
                    }
                    Button {
                        UIPasteboard.general.string = line.text
                    } label: {
                        Label("Copy line", systemImage: "doc.on.doc")
                    }
                }

                if isSelected && line.kind != .noNewline {
                    askAgentInlineBar(file: file, line: line)
                }
            }
        } else {
            Color(PocketTheme.elevated.opacity(0.5))
                .frame(minHeight: 20)
        }
    }

    private func askAgentInlineBar(file: GitDiffFile, line: GitDiffLine) -> some View {
        let location = line.anchorLineNumber.map { "\(file.newPath):\($0)" } ?? file.newPath
        let isTerminal = request.transport == .terminal
        return HStack(spacing: 8) {
            Button {
                triggerAskAgent(file: file, line: line)
            } label: {
                Label(
                    isTerminal ? "Insert \(location)" : "Ask Agent about \(location)",
                    systemImage: isTerminal ? "terminal" : "sparkles"
                )
                .font(.caption.weight(.semibold))
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.small)
            .tint(PocketTheme.accent)
            .accessibilityIdentifier("diffViewer.askAgentLineButton")

            Button {
                copyAskAgentReference(file: file, line: line)
            } label: {
                Label("Copy", systemImage: "doc.on.clipboard")
                    .font(.caption.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .accessibilityLabel("Copy reference for \(location)")
            .accessibilityIdentifier("diffViewer.copyReferenceLineButton")

            Text(isTerminal ? "Inserts in terminal (never runs)" : "Pre-fills composer (never auto-sends)")
                .font(.caption2)
                .foregroundStyle(PocketTheme.textDim)
                .lineLimit(1)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(PocketTheme.accent.opacity(0.08))
    }

    private func askAgentFeedbackBanner(_ feedback: AskAgentFeedback) -> some View {
        let icon: String
        let tint: Color
        let message: String
        switch feedback {
        case .copied(let text):
            icon = "checkmark.circle.fill"
            tint = PocketTheme.ok
            message = text
        case .unavailable(let text):
            icon = "exclamationmark.triangle.fill"
            tint = PocketTheme.warn
            message = text
        }
        return HStack(spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(tint)
            Text(message)
                .font(.caption)
                .foregroundStyle(PocketTheme.text)
            Spacer(minLength: 0)
            Button {
                askAgentFeedback = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss notice")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(tint.opacity(0.12))
        .overlay(alignment: .bottom) {
            Rectangle().fill(PocketTheme.border).frame(height: 0.5)
        }
        .accessibilityIdentifier("diffViewer.askAgentFeedbackBanner")
    }

    private var emptyDiffCard: some View {
        VStack(spacing: 10) {
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 32))
                .foregroundStyle(PocketTheme.ok)
            Text("Working tree clean")
                .font(.headline)
                .foregroundStyle(adaptiveTextColor)
            Text("No uncommitted changes against HEAD in this session directory.")
                .font(.footnote)
                .foregroundStyle(adaptiveDimColor)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 32)
        .padding(.horizontal, 16)
        .background(adaptiveSurfaceBg, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityIdentifier("diffViewer.emptyDiffState")
    }

    // MARK: - Artifacts Tab

    private var artifactsTabBody: some View {
        List {
            if let quickLookError {
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(PocketTheme.warn)
                        Text(quickLookError)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
            }

            if let artifactsError = diffStore.artifactsError {
                Section {
                    Text(artifactsError)
                        .font(.footnote)
                        .foregroundStyle(PocketTheme.danger)
                }
            } else if diffStore.isLoadingArtifacts && diffStore.artifacts.isEmpty {
                Section {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Loading artifacts…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .padding(.vertical, 8)
                }
            } else if diffStore.artifacts.isEmpty {
                Section {
                    VStack(spacing: 8) {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 28))
                            .foregroundStyle(PocketTheme.textDim)
                        Text(diffStore.artifactsSupported ? "No artifacts yet" : "Artifacts unavailable")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PocketTheme.text)
                        Text(
                            diffStore.artifactsSupported
                                ? "Files generated by this session will appear here for native Quick Look review."
                                : "This session does not expose an agent artifact directory."
                        )
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                        .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 20)
                }
                .accessibilityIdentifier("diffViewer.emptyArtifactsState")
            } else {
                let primary = diffStore.artifacts.filter { !$0.scratch }
                let scratch = diffStore.artifacts.filter(\.scratch)

                if !primary.isEmpty {
                    Section("Session Artifacts") {
                        ForEach(primary) { item in
                            artifactRow(item)
                        }
                    }
                }
                if !scratch.isEmpty {
                    Section("Scratch") {
                        ForEach(scratch) { item in
                            artifactRow(item)
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .accessibilityIdentifier("diffViewer.artifactsList")
    }

    private func artifactRow(_ item: DiffViewerArtifactItem) -> some View {
        Button {
            openArtifactInQuickLook(item)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: artifactSymbol(for: item))
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .frame(width: 28, height: 28)
                    .background(PocketTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: 7))

                VStack(alignment: .leading, spacing: 2) {
                    Text(item.name)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(adaptiveTextColor)
                        .lineLimit(1)
                    if let summary = item.summary, !summary.isEmpty {
                        Text(summary)
                            .font(.caption)
                            .foregroundStyle(adaptiveDimColor)
                            .lineLimit(2)
                    }
                    Text(formatBytes(item.size))
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(adaptiveDimColor)
                }

                Spacer(minLength: 4)

                Image(systemName: item.mimeType != nil ? "eye" : "doc")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(item.mimeType != nil ? PocketTheme.accent : PocketTheme.textDim)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(appLock.isLocked)
        .accessibilityIdentifier("diffViewer.artifactRow.\(item.name)")
    }

    // MARK: - Helpers & Actions

    private var lockedPlaceholderView: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to review diffs.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func bannerCard(icon: String, tint: Color, message: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .foregroundStyle(tint)
                .padding(.top, 1)
            Text(message)
                .font(.footnote)
                .foregroundStyle(adaptiveTextColor)
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(tint.opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func stepHunk(by delta: Int) {
        guard !hunkAnchors.isEmpty else { return }
        HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
        let count = hunkAnchors.count
        currentHunkIndex = ((currentHunkIndex + delta) % count + count) % count
        scrollTargetID = hunkAnchors[currentHunkIndex].hunkID
    }

    private func jumpToRequestedFileIfPresent(_ requestedPath: String?) {
        guard let requestedPath, !requestedPath.isEmpty else { return }
        if let matchedPath = NativeTurnChangedFilesExtractor.matchDiffFilePath(
            requestedRelPath: requestedPath,
            in: diffStore.document.files
        ),
           let match = diffStore.document.files.first(where: {
               $0.newPath == matchedPath || $0.oldPath == matchedPath
           }) {
            scrollTargetID = match.id
        } else if let match = diffStore.document.files.first(where: {
            $0.newPath == requestedPath || $0.oldPath == requestedPath
        }) {
            scrollTargetID = match.id
        }
    }

    private func triggerAskAgent(file: GitDiffFile, line: GitDiffLine) {
        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else {
            askAgentFeedback = .unavailable("Unlock PocketAgent before sending a diff reference.")
            return
        }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        let prompt = GitDiffPromptFormatter.askAgentPrompt(
            filePath: file.newPath,
            lineNumber: line.anchorLineNumber,
            snippet: line.text
        )
        let payload = DiffViewerAskAgentPayload(
            sessionId: request.sessionId,
            hostId: request.hostId,
            kind: request.kind,
            filePath: file.newPath,
            lineNumber: line.anchorLineNumber,
            promptText: prompt
        )
        let outcome = onAskAgent(payload)
        switch outcome {
        case .deliveredToNativeComposer, .dispatchedToWebView:
            if isEmbeddedInInspector {
                HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                askAgentFeedback = .copied("Pre-filled composer (not sent).")
            } else {
                askAgentFeedback = nil
                cancelActiveQuickLook()
                diffStore.clearAll()
                onDismiss()
            }
        case .unavailable(let reason):
            HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
            askAgentFeedback = .unavailable(reason)
        }
    }

    private func copyAskAgentReference(file: GitDiffFile, line: GitDiffLine) {
        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else { return }
        let location = line.anchorLineNumber.map { "\(file.newPath):\($0)" } ?? file.newPath
        let text: String
        if request.transport == .terminal,
           let terminalPaste = GitDiffPromptFormatter.terminalAskAgentPaste(
               filePath: file.newPath,
               lineNumber: line.anchorLineNumber,
               snippet: line.text
           ) {
            text = terminalPaste.plainText
        } else {
            text = GitDiffPromptFormatter.askAgentPrompt(
                filePath: file.newPath,
                lineNumber: line.anchorLineNumber,
                snippet: line.text
            )
        }
        UIPasteboard.general.string = text
        HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
        askAgentFeedback = .copied("Copied reference for \(location) to clipboard.")
    }

    private func openArtifactInQuickLook(_ item: DiffViewerArtifactItem) {
        guard AppLockPolicy.allowsDiffViewerPresentation(isLocked: appLock.isLocked) else { return }
        guard let profile,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            quickLookError = "Server origin is unavailable."
            return
        }
        guard let mimeType = item.mimeType,
              QuickLookMimeAllowlist.normalize(mimeType) != nil else {
            quickLookError = "Quick Look preview is not supported for \(item.displayName)."
            return
        }
        guard let presenter = presenterViewController?.topmostPresentedController() else {
            quickLookError = "Could not open Quick Look right now."
            return
        }
        guard QuickLookPresenter.isSupportedOnCurrentDevice else {
            quickLookError = "Quick Look is unavailable on this device."
            return
        }
        quickLookError = nil
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)

        cancelActiveQuickLook()
        let qlRequest = QuickLookRequest(
            requestId: "diff_art_\(UUID().uuidString.prefix(12))",
            url: item.fileURLString,
            filename: item.displayName,
            mimeType: mimeType,
            allowMarkup: false
        )
        activeQuickLookHandle = QuickLookPresenter.present(
            request: qlRequest,
            originGuard: originGuard,
            isLockedProvider: { [weak appLock] in appLock?.isLocked ?? true },
            from: presenter
        ) { result in
            activeQuickLookHandle = nil
            if result.status == "cancelled",
               let reason = result.reason,
               reason != .unmodified && reason != .user && reason != .dismissed {
                quickLookError = "Could not preview \(item.displayName) (\(reason.rawValue))."
            }
        }
    }

    private func cancelActiveQuickLook() {
        activeQuickLookHandle?.cancelAndDismiss(notifyReason: nil)
        activeQuickLookHandle = nil
    }

    private func cleanupAndDismiss() {
        cancelActiveQuickLook()
        diffStore.clearAll()
        onDismiss()
    }

    private func badgeColor(for kind: GitDiffFileChangeKind) -> Color {
        switch kind {
        case .added, .untracked: return PocketTheme.ok
        case .deleted: return PocketTheme.danger
        case .renamed, .copied: return PocketTheme.accent
        case .modified: return PocketTheme.warn
        case .binary: return PocketTheme.textDim
        }
    }

    private func lineBackgroundColor(for kind: GitDiffLineKind) -> Color {
        switch kind {
        case .addition: return PocketTheme.ok.opacity(0.11)
        case .deletion: return PocketTheme.danger.opacity(0.11)
        case .context: return PocketTheme.background
        case .noNewline: return PocketTheme.elevated
        }
    }

    private func gutterTextColor(for kind: GitDiffLineKind) -> Color {
        switch kind {
        case .addition: return PocketTheme.ok
        case .deletion: return PocketTheme.danger
        case .context, .noNewline: return PocketTheme.textDim
        }
    }

    private func artifactSymbol(for item: DiffViewerArtifactItem) -> String {
        switch item.kind.lowercased() {
        case "markdown": return "doc.richtext"
        case "image": return "photo"
        case "text": return "doc.plaintext"
        default: return "doc"
        }
    }

    private func formatBytes(_ size: Int) -> String {
        if size < 1024 { return "\(size) B" }
        if size < 1024 * 1024 { return String(format: "%.1f KB", Double(size) / 1024.0) }
        return String(format: "%.2f MB", Double(size) / (1024.0 * 1024.0))
    }
}

struct DiffViewerSheetSizingModifier: ViewModifier {
    func body(content: Content) -> some View {
        #if compiler(>=6.0)
        if #available(iOS 18.0, *), UIDevice.current.userInterfaceIdiom == .pad {
            content.presentationSizing(.page)
        } else {
            content.presentationDetents([.large])
        }
        #else
        content.presentationDetents([.large])
        #endif
    }
}

private struct DiffViewerPresenterBridge: UIViewControllerRepresentable {
    let onResolve: (UIViewController) -> Void

    func makeUIViewController(context: Context) -> UIViewController {
        let controller = UIViewController()
        controller.view.backgroundColor = .clear
        controller.view.isUserInteractionEnabled = false
        Task { @MainActor in
            onResolve(controller)
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: UIViewController, context: Context) {
        Task { @MainActor in
            onResolve(uiViewController)
        }
    }
}

private extension UIViewController {
    func topmostPresentedController() -> UIViewController {
        var top: UIViewController = self
        while let presented = top.presentedViewController {
            top = presented
        }
        return top
    }
}
#endif
