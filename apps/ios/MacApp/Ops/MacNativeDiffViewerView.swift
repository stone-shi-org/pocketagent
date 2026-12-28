#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Dedicated full-size native macOS Git Diff & Session Artifact Reviewer (`PA-421`,
/// mirrors iOS `PA-362` `NativeDiffViewerView`).
///
/// Features:
/// - Side-by-side (default on macOS) and unified diff toggle reusing `GitDiffParser`.
/// - Collapsible changed-files sidebar rail plus toolbar file-jumper `Menu`.
/// - Prev/Next hunk navigation with live hunk counter.
/// - Line-level **Ask Agent** pre-fill (and safe terminal bracketed paste for PTY
///   sessions) — strictly pre-fill only, NEVER auto-sending or executing.
/// - Session / planner **Artifacts** tab opening same-origin previews via native
///   `QLPreviewPanel` (`MacQuickLookPresenter`) in `0700`/`0600` temp dirs wiped on dismiss.
/// - Strictly memory-only: clears immediately on dismiss, App Lock, logout, server switch,
///   or server deletion.
public struct MacNativeDiffViewerView: View {
    private enum AskAgentFeedback: Equatable {
        case copied(String)
        case unavailable(String)
    }

    @ObservedObject var appState: MacAppState
    @ObservedObject var diffStore: MacDiffViewerStore
    @ObservedObject private var summaryManager = MacOnDeviceSummaryManager.shared

    public let profile: ServerProfile?
    public let request: DiffViewerOpenRequest
    public let onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome
    public let onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)?
    public let onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)?
    public let onDismiss: () -> Void

    @State private var activeTab: DiffViewerTab
    @State private var useSideBySide = MacOpsPolicy.defaultDiffSideBySide
    @State private var showFileSidebar = true
    @State private var selectedLineID: String?
    @State private var currentHunkIndex = 0
    @State private var scrollTargetID: String?
    @State private var quickLookError: String?
    @State private var loadingArtifactName: String?
    @State private var askAgentFeedback: AskAgentFeedback?
    @State private var activeQuickLookHandle: MacQuickLookPresentationHandle?
    @State private var showOnDeviceSummary = false

    public init(
        appState: MacAppState,
        diffStore: MacDiffViewerStore,
        profile: ServerProfile?,
        request: DiffViewerOpenRequest,
        onAskAgent: @escaping (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
        onOpenFileBrowser: ((FileBrowserOpenRequest) -> Void)? = nil,
        onShareRouteQR: ((RouteHandoffQRPayload, String, HostColorBadgeInfo?) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.diffStore = diffStore
        self.profile = profile
        self.request = request
        self.onAskAgent = onAskAgent
        self.onOpenFileBrowser = onOpenFileBrowser
        self.onShareRouteQR = onShareRouteQR
        self.onDismiss = onDismiss
        _activeTab = State(initialValue: request.kind == .plannerChat ? .artifacts : request.initialTab)
    }

    private var effectiveTab: DiffViewerTab {
        request.kind == .plannerChat ? .artifacts : activeTab
    }

    private var hunkAnchors: [GitDiffHunkAnchor] {
        diffStore.document.hunkAnchors
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked {
                lockedPlaceholder
            } else {
                switch effectiveTab {
                case .diff:
                    diffTabBody
                case .artifacts:
                    artifactsTabBody
                }
            }
        }
        .frame(minWidth: 880, idealWidth: 1140, minHeight: 540, idealHeight: 720)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macDiffViewer.sheet")
        .task(id: "\(profile?.id.uuidString ?? "none"):\(request.id)") {
            guard !appState.isLocked,
                  AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else {
                cleanupAndDismiss()
                return
            }
            resetLocalState()
            await diffStore.load(
                profile: profile,
                request: request,
                isLocked: appState.isLocked,
                forceRefresh: true
            )
            guard !Task.isCancelled, !appState.isLocked else { return }
            jumpToInitialPathIfPresent()
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                cleanupAndDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            cancelActiveQuickLook()
            resetLocalState()
            diffStore.clearAll()
            if appState.isLocked {
                onDismiss()
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            cancelActiveQuickLook()
            resetLocalState()
            diffStore.clearAll()
        }
        .onChange(of: profile?.id) { _, _ in
            cancelActiveQuickLook()
            resetLocalState()
            diffStore.clearAll()
        }
        .onDisappear {
            cancelActiveQuickLook()
            resetLocalState()
            diffStore.clearAll()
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

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 12) {
            Image(systemName: effectiveTab == .diff ? "doc.text.magnifyingglass" : "doc.richtext")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(effectiveTab == .diff ? "Git Diff" : "Artifacts")
                        .font(.headline)
                    if let profile,
                       let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: request.hostId) {
                        MacHostColorBadgePill(badge: badge, compact: true)
                    } else if let hostId = request.hostId, !hostId.isEmpty {
                        Text(hostId)
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1)
                            .background(Color(nsColor: .controlBackgroundColor), in: Capsule())
                            .foregroundStyle(.secondary)
                    }
                    if request.transport == .terminal {
                        Label("PTY", systemImage: "terminal")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                }
                if !diffStore.cwd.isEmpty {
                    Text(diffStore.cwd)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                } else if let profile {
                    Text(profile.name)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            if request.kind == .session {
                Picker("View", selection: $activeTab) {
                    Text("Diff (\(diffStore.document.files.count))").tag(DiffViewerTab.diff)
                    Text("Artifacts (\(diffStore.artifacts.count))").tag(DiffViewerTab.artifacts)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 240)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macDiffViewer.tabPicker")
            }

            Spacer(minLength: 8)

            if effectiveTab == .diff,
               !diffStore.document.files.isEmpty,
               summaryManager.shouldShowAction(isLocked: appState.isLocked) {
                Button {
                    guard AppLockPolicy.allowsOnDeviceSummary(isLocked: appState.isLocked) else { return }
                    let formatted = OnDeviceSummaryPolicy.formatGitDiffForSummary(document: diffStore.document)
                    if summaryManager.summarize(
                        rawText: formatted,
                        kind: .gitDiff,
                        sourceTitle: diffStore.cwd.isEmpty ? "Git Diff" : (diffStore.cwd as NSString).lastPathComponent,
                        isLocked: appState.isLocked
                    ) {
                        showOnDeviceSummary = true
                    }
                } label: {
                    Label("Summarize Diff", systemImage: "sparkles")
                        .font(.caption.weight(.medium))
                }
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Summarize Git diff strictly on-device (Apple Intelligence)")
                .accessibilityIdentifier("macDiffViewer.summarizeButton")
            }

            if request.kind == .session, let onOpenFileBrowser {
                Button {
                    guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appState.isLocked) else { return }
                    let cwd = diffStore.cwd.isEmpty ? nil : diffStore.cwd
                    onOpenFileBrowser(FileBrowserOpenRequest(
                        source: .session(
                            sessionID: request.sessionId,
                            hostID: request.hostId,
                            title: "Workspace Files",
                            cwd: cwd,
                            transport: request.transport
                        )
                    ))
                } label: {
                    Label("Browse Files", systemImage: "folder")
                        .font(.caption.weight(.medium))
                }
                .controlSize(.small)
                .disabled(appState.isLocked)
                .help("Open workspace file browser and Code Reader")
                .accessibilityIdentifier("macDiffViewer.browseFilesButton")
            }

            if let onShareRouteQR,
               let profile,
               case .success(let qrPayload) = RouteHandoffQRBuilder.buildForDiff(profile: profile, request: request) {
                Button {
                    guard AppLockPolicy.allowsRouteHandoffQR(isLocked: appState.isLocked) else { return }
                    let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: request.hostId)
                    onShareRouteQR(qrPayload, profile.name, badge)
                } label: {
                    Image(systemName: "qrcode")
                }
                .buttonStyle(.borderless)
                .disabled(appState.isLocked)
                .help("Share View as QR (zero-secret)")
                .accessibilityLabel("Share View as QR")
                .accessibilityIdentifier("macDiffViewer.shareRouteQRButton")
            }

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    await diffStore.load(
                        profile: profile,
                        request: request,
                        isLocked: appState.isLocked,
                        forceRefresh: true
                    )
                }
            } label: {
                if diffStore.isLoadingDiff || diffStore.isLoadingArtifacts {
                    ProgressView().controlSize(.small)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked || diffStore.isLoadingDiff || diffStore.isLoadingArtifacts)
            .help("Refresh diff and artifacts")
            .accessibilityLabel("Refresh diff and artifacts")
            .accessibilityIdentifier("macDiffViewer.refreshButton")

            Button("Done") {
                cleanupAndDismiss()
            }
            .keyboardShortcut(.escape, modifiers: [])
            .controlSize(.regular)
            .accessibilityIdentifier("macDiffViewer.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    // MARK: - Diff Tab

    private var diffTabBody: some View {
        VStack(spacing: 0) {
            if !diffStore.document.files.isEmpty {
                diffControlsBar
                Divider()
            }

            if let feedback = askAgentFeedback {
                askAgentFeedbackBanner(feedback)
                Divider()
            }

            if let diffError = diffStore.diffError {
                VStack(spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.title2)
                        .foregroundStyle(.orange)
                    Text("Could not load diff")
                        .font(.headline)
                    Text(diffError)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 420)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(24)
                .accessibilityIdentifier("macDiffViewer.errorBanner")
            } else if diffStore.isLoadingDiff && diffStore.document.files.isEmpty {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading working-tree diff…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if diffStore.document.files.isEmpty {
                emptyDiffView
            } else {
                ScrollViewReader { proxy in
                    HSplitView {
                        if showFileSidebar {
                            changedFilesSidebar
                                .frame(minWidth: 200, idealWidth: 250, maxWidth: 340)
                        }

                        ScrollView(.vertical) {
                            LazyVStack(alignment: .leading, spacing: 14) {
                                if diffStore.document.isTruncated,
                                   let reason = diffStore.document.truncationReason {
                                    HStack(spacing: 8) {
                                        Image(systemName: "scissors")
                                            .foregroundStyle(.orange)
                                        Text(reason)
                                            .font(.caption)
                                        Spacer()
                                    }
                                    .padding(10)
                                    .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
                                    .accessibilityIdentifier("macDiffViewer.truncationBanner")
                                }

                                ForEach(diffStore.document.files) { file in
                                    fileDiffCard(file)
                                        .id(file.id)
                                }
                            }
                            .padding(14)
                        }
                        .frame(minWidth: 520, maxWidth: .infinity, maxHeight: .infinity)
                        .background(Color(nsColor: .textBackgroundColor).opacity(0.45))
                    }
                    .onChange(of: scrollTargetID) { _, target in
                        guard let target else { return }
                        withAnimation(.easeInOut(duration: 0.18)) {
                            proxy.scrollTo(target, anchor: .top)
                        }
                    }
                }
            }
        }
    }

    private var diffControlsBar: some View {
        HStack(spacing: 10) {
            Button {
                showFileSidebar.toggle()
            } label: {
                Image(systemName: "sidebar.left")
                    .foregroundStyle(showFileSidebar ? Color.accentColor : .secondary)
            }
            .buttonStyle(.borderless)
            .help(showFileSidebar ? "Hide changed files list" : "Show changed files list")
            .accessibilityLabel("Toggle changed files list")

            Menu {
                ForEach(diffStore.document.files) { file in
                    Button {
                        scrollTargetID = file.id
                    } label: {
                        Text("[\(file.kind.badgeText)] \(file.displayPath) (+\(file.additions) -\(file.deletions))")
                    }
                }
            } label: {
                Label("Jump to File (\(diffStore.document.files.count))", systemImage: "doc.text")
                    .font(.caption.weight(.medium))
            }
            .controlSize(.small)
            .menuStyle(.borderedButton)
            .fixedSize()
            .accessibilityIdentifier("macDiffViewer.fileJumperMenu")

            if !hunkAnchors.isEmpty {
                HStack(spacing: 2) {
                    Button {
                        stepHunk(by: -1)
                    } label: {
                        Image(systemName: "chevron.up")
                            .font(.caption.weight(.bold))
                            .frame(width: 24, height: 22)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .help("Previous hunk")
                    .accessibilityLabel("Previous hunk")
                    .accessibilityIdentifier("macDiffViewer.prevHunkButton")

                    Text("Hunk \(min(currentHunkIndex + 1, hunkAnchors.count))/\(hunkAnchors.count)")
                        .font(.caption.monospacedDigit().weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)

                    Button {
                        stepHunk(by: 1)
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.caption.weight(.bold))
                            .frame(width: 24, height: 22)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .help("Next hunk")
                    .accessibilityLabel("Next hunk")
                    .accessibilityIdentifier("macDiffViewer.nextHunkButton")
                }
            }

            HStack(spacing: 6) {
                Text("\(diffStore.document.files.count) file\(diffStore.document.files.count == 1 ? "" : "s")")
                    .font(.caption.weight(.semibold))
                Text("+\(diffStore.document.totalAdditions)")
                    .font(.caption.monospacedDigit().weight(.bold))
                    .foregroundStyle(.green)
                Text("-\(diffStore.document.totalDeletions)")
                    .font(.caption.monospacedDigit().weight(.bold))
                    .foregroundStyle(.red)
            }
            .padding(.leading, 4)
            .accessibilityIdentifier("macDiffViewer.summaryBar")

            Spacer(minLength: 8)

            Text(request.transport == .terminal
                 ? "Click any line to insert ref (never runs)"
                 : "Click any line to Ask Agent (never auto-sends)")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)

            Picker("Layout", selection: $useSideBySide) {
                Label("Split", systemImage: "rectangle.split.2x1").tag(true)
                Label("Unified", systemImage: "rectangle.split.1x2").tag(false)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 170)
            .controlSize(.small)
            .accessibilityIdentifier("macDiffViewer.layoutModeToggle")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(Color(nsColor: .windowBackgroundColor))
    }

    private var changedFilesSidebar: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Changed Files")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Text("\(diffStore.document.files.count)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(Color(nsColor: .controlBackgroundColor))

            Divider()

            List(diffStore.document.files) { file in
                Button {
                    scrollTargetID = file.id
                } label: {
                    HStack(spacing: 6) {
                        Text(file.kind.badgeText)
                            .font(.system(size: 10, weight: .bold, design: .monospaced))
                            .frame(width: 24)
                            .padding(.vertical, 1)
                            .background(badgeColor(for: file.kind).opacity(0.16), in: RoundedRectangle(cornerRadius: 4))
                            .foregroundStyle(badgeColor(for: file.kind))

                        VStack(alignment: .leading, spacing: 1) {
                            Text((file.newPath as NSString).lastPathComponent)
                                .font(.caption.monospaced().weight(.medium))
                                .lineLimit(1)
                            let parent = (file.newPath as NSString).deletingLastPathComponent
                            if !parent.isEmpty && parent != "." {
                                Text(parent)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }

                        Spacer(minLength: 4)

                        if !file.isBinary && file.kind != .untracked {
                            HStack(spacing: 3) {
                                if file.additions > 0 {
                                    Text("+\(file.additions)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.green)
                                }
                                if file.deletions > 0 {
                                    Text("-\(file.deletions)")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(.red)
                                }
                            }
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("macDiffViewer.sidebarFile.\(file.newPath)")
            }
            .listStyle(.inset)
        }
    }

    private func fileDiffCard(_ file: GitDiffFile) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(file.kind.badgeText)
                    .font(.caption2.monospaced().weight(.bold))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(badgeColor(for: file.kind).opacity(0.16), in: RoundedRectangle(cornerRadius: 4))
                    .foregroundStyle(badgeColor(for: file.kind))

                Text(file.displayPath)
                    .font(.caption.monospaced().weight(.semibold))
                    .textSelection(.enabled)
                    .lineLimit(2)

                Spacer(minLength: 8)

                if request.kind == .session,
                   !file.isBinary,
                   file.kind != .deleted,
                   let onOpenFileBrowser {
                    Button {
                        guard AppLockPolicy.allowsFileBrowserPresentation(isLocked: appState.isLocked) else { return }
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
                        Label("Open File", systemImage: "doc.text")
                            .font(.caption2.weight(.medium))
                    }
                    .controlSize(.mini)
                    .disabled(appState.isLocked)
                    .accessibilityIdentifier("macDiffViewer.openFile.\(file.newPath)")
                }

                if !file.isBinary && file.kind != .untracked {
                    HStack(spacing: 5) {
                        if file.additions > 0 {
                            Text("+\(file.additions)")
                                .font(.caption2.monospacedDigit().weight(.bold))
                                .foregroundStyle(.green)
                        }
                        if file.deletions > 0 {
                            Text("-\(file.deletions)")
                                .font(.caption2.monospacedDigit().weight(.bold))
                                .foregroundStyle(.red)
                        }
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(Color(nsColor: .controlBackgroundColor))

            Divider()

            if file.isBinary {
                HStack(spacing: 8) {
                    Image(systemName: "doc.zipper")
                        .foregroundStyle(.secondary)
                    Text("Binary file changed — text preview unavailable.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(12)
            } else if file.kind == .untracked && file.hunks.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "doc.badge.plus")
                        .foregroundStyle(Color.accentColor)
                    Text("Untracked file (not staged or committed in HEAD).")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(12)
            } else if file.hunks.isEmpty {
                Text("Mode or metadata change only.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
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
                    .foregroundStyle(.orange)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
            }
        }
        .background(Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
        )
    }

    private func hunkSection(file: GitDiffFile, hunk: GitDiffHunk) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(hunk.header)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(Color.accentColor)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(Color.accentColor.opacity(0.08))

            if useSideBySide {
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
            .frame(minWidth: 680, alignment: .leading)
        }
    }

    private func unifiedDiffLineRow(file: GitDiffFile, line: GitDiffLine) -> some View {
        let isSelected = selectedLineID == line.id
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text(line.oldLineNumber.map(String.init) ?? "")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(gutterTextColor(for: line.kind))
                    .frame(width: 42, alignment: .trailing)
                    .padding(.trailing, 6)

                Text(line.newLineNumber.map(String.init) ?? "")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(gutterTextColor(for: line.kind))
                    .frame(width: 42, alignment: .trailing)
                    .padding(.trailing, 8)

                Text(line.prefixSymbol)
                    .font(.system(size: 12, weight: .bold, design: .monospaced))
                    .foregroundStyle(gutterTextColor(for: line.kind))
                    .frame(width: 14, alignment: .center)

                Text(line.text.isEmpty ? " " : line.text)
                    .font(.system(size: 12, design: .monospaced))
                    .fixedSize(horizontal: true, vertical: false)

                Spacer(minLength: 16)
            }
            .padding(.vertical, 1.5)
            .background(isSelected ? Color.accentColor.opacity(0.16) : lineBackgroundColor(for: line.kind))
            .contentShape(Rectangle())
            .onTapGesture {
                guard !appState.isLocked, line.kind != .noNewline else { return }
                selectedLineID = isSelected ? nil : line.id
            }
            .contextMenu {
                lineContextMenu(file: file, line: line)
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
                        .fill(Color(nsColor: .separatorColor))
                        .frame(width: 1)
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
                        .frame(width: 38, alignment: .trailing)

                    Text(line.prefixSymbol)
                        .font(.system(size: 11.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(gutterTextColor(for: line.kind))
                        .frame(width: 12)

                    Text(line.text.isEmpty ? " " : line.text)
                        .font(.system(size: 11.5, design: .monospaced))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background(isSelected ? Color.accentColor.opacity(0.16) : lineBackgroundColor(for: line.kind))
                .contentShape(Rectangle())
                .onTapGesture {
                    guard !appState.isLocked, line.kind != .noNewline else { return }
                    selectedLineID = isSelected ? nil : cellKey
                }
                .contextMenu {
                    lineContextMenu(file: file, line: line)
                }

                if isSelected && line.kind != .noNewline {
                    askAgentInlineBar(file: file, line: line)
                }
            }
        } else {
            Color(nsColor: .controlBackgroundColor).opacity(0.55)
                .frame(minHeight: 19, maxHeight: .infinity)
        }
    }

    @ViewBuilder
    private func lineContextMenu(file: GitDiffFile, line: GitDiffLine) -> some View {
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
            guard !appState.isLocked else { return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(line.text, forType: .string)
            askAgentFeedback = .copied("Copied line to clipboard.")
        } label: {
            Label("Copy line", systemImage: "doc.on.doc")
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
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macDiffViewer.askAgentLineButton")

            Button {
                copyAskAgentReference(file: file, line: line)
            } label: {
                Label("Copy", systemImage: "doc.on.clipboard")
                    .font(.caption.weight(.medium))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macDiffViewer.copyReferenceLineButton")

            Text(isTerminal ? "Inserts in terminal (never runs)" : "Pre-fills composer (never auto-sends)")
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Color.accentColor.opacity(0.10))
    }

    private func askAgentFeedbackBanner(_ feedback: AskAgentFeedback) -> some View {
        let icon: String
        let tint: Color
        let message: String
        switch feedback {
        case .copied(let text):
            icon = "checkmark.circle.fill"
            tint = .green
            message = text
        case .unavailable(let text):
            icon = "exclamationmark.triangle.fill"
            tint = .orange
            message = text
        }
        return HStack(spacing: 8) {
            Image(systemName: icon).foregroundStyle(tint)
            Text(message).font(.caption)
            Spacer()
            Button {
                askAgentFeedback = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss notice")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(tint.opacity(0.12))
        .accessibilityIdentifier("macDiffViewer.askAgentFeedbackBanner")
    }

    private var emptyDiffView: some View {
        VStack(spacing: 10) {
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 34))
                .foregroundStyle(.green)
            Text("Working tree clean")
                .font(.headline)
            Text("No uncommitted changes against HEAD in this session directory.")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
        .accessibilityIdentifier("macDiffViewer.emptyDiffState")
    }

    // MARK: - Artifacts Tab

    private var artifactsTabBody: some View {
        VStack(spacing: 0) {
            if let quickLookError {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(quickLookError)
                        .font(.caption)
                    Spacer()
                    Button {
                        self.quickLookError = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Color.orange.opacity(0.12))
                Divider()
            }

            if let artifactsError = diffStore.artifactsError {
                VStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                    Text(artifactsError)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if diffStore.isLoadingArtifacts && diffStore.artifacts.isEmpty {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Loading artifacts…")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if diffStore.artifacts.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 30))
                        .foregroundStyle(.secondary)
                    Text(diffStore.artifactsSupported ? "No artifacts yet" : "Artifacts unavailable")
                        .font(.headline)
                    Text(diffStore.artifactsSupported
                         ? "Files generated by this session appear here for native Quick Look review."
                         : "This session does not expose an agent artifact directory.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityIdentifier("macDiffViewer.emptyArtifactsState")
            } else {
                let primary = diffStore.artifacts.filter { !$0.scratch }
                let scratch = diffStore.artifacts.filter(\.scratch)
                List {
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
                .listStyle(.inset)
                .accessibilityIdentifier("macDiffViewer.artifactsList")
            }
        }
    }

    private func artifactRow(_ item: DiffViewerArtifactItem) -> some View {
        let isSupported = item.mimeType.flatMap(QuickLookMimeAllowlist.normalize) != nil
        let isDownloading = loadingArtifactName == item.name
        return HStack(spacing: 10) {
            Image(systemName: artifactSymbol(for: item))
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Color.accentColor)
                .frame(width: 28, height: 28)
                .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 6))

            VStack(alignment: .leading, spacing: 2) {
                Text(item.name)
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                if let summary = item.summary, !summary.isEmpty {
                    Text(summary)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
                Text(MacOpsPolicy.formatByteCount(item.size))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }

            Spacer(minLength: 8)

            Button {
                openArtifactInQuickLook(item)
            } label: {
                if isDownloading {
                    ProgressView().controlSize(.small)
                } else {
                    Label("Quick Look", systemImage: "eye")
                        .font(.caption.weight(.medium))
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(appState.isLocked || !isSupported || isDownloading)
            .help(isSupported
                  ? "Preview via native Quick Look (temp file cleaned on dismiss)"
                  : "Quick Look preview is not supported for this file type")
        }
        .padding(.vertical, 3)
        .accessibilityIdentifier("macDiffViewer.artifactRow.\(item.name)")
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to review diffs.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Actions & Cleanup

    private func stepHunk(by delta: Int) {
        guard let next = MacOpsPolicy.stepHunkIndex(
            current: currentHunkIndex,
            delta: delta,
            count: hunkAnchors.count
        ) else { return }
        currentHunkIndex = next
        scrollTargetID = hunkAnchors[next].hunkID
    }

    private func jumpToInitialPathIfPresent() {
        guard let initialPath = request.initialPath, !initialPath.isEmpty else { return }
        if let match = diffStore.document.files.first(where: {
            $0.newPath == initialPath || $0.oldPath == initialPath
        }) {
            scrollTargetID = match.id
        }
    }

    private func triggerAskAgent(file: GitDiffFile, line: GitDiffLine) {
        guard !appState.isLocked,
              AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else {
            askAgentFeedback = .unavailable("Unlock PocketAgent before sending a diff reference.")
            return
        }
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
        switch onAskAgent(payload) {
        case .deliveredToNativeComposer, .dispatchedToWebView:
            askAgentFeedback = nil
            cleanupAndDismiss()
        case .unavailable(let reason):
            askAgentFeedback = .unavailable(reason)
        }
    }

    private func copyAskAgentReference(file: GitDiffFile, line: GitDiffLine) {
        guard !appState.isLocked else { return }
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
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        askAgentFeedback = .copied("Copied reference for \(location) to clipboard.")
    }

    private func openArtifactInQuickLook(_ item: DiffViewerArtifactItem) {
        guard !appState.isLocked,
              AppLockPolicy.allowsDiffViewerPresentation(isLocked: appState.isLocked) else {
            return
        }
        guard let profile,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            quickLookError = "Server origin is unavailable."
            return
        }
        switch MacOpsPolicy.resolveQuickLookRequest(for: item, profile: profile, requestIDPrefix: "diff_art_") {
        case .failure(let error):
            quickLookError = error.message
        case .success(let qlRequest):
            quickLookError = nil
            loadingArtifactName = item.name
            cancelActiveQuickLook()
            let lockState = appState
            activeQuickLookHandle = MacQuickLookPresenter.shared.present(
                request: qlRequest,
                originGuard: originGuard,
                cookieProvider: appState.cookieProvider,
                isLockedProvider: { [weak lockState] in lockState?.isLocked ?? true },
                onPresented: {
                    if loadingArtifactName == item.name {
                        loadingArtifactName = nil
                    }
                }
            ) { result in
                if loadingArtifactName == item.name {
                    loadingArtifactName = nil
                }
                activeQuickLookHandle = nil
                if result.status == "cancelled",
                   let reason = result.reason,
                   reason != .unmodified && reason != .user && reason != .dismissed {
                    quickLookError = "Could not preview \(item.displayName) (\(reason.rawValue))."
                }
            }
        }
    }

    private func cancelActiveQuickLook() {
        loadingArtifactName = nil
        activeQuickLookHandle?.cancelAndDismiss(notifyReason: nil)
        activeQuickLookHandle = nil
    }

    private func resetLocalState() {
        selectedLineID = nil
        currentHunkIndex = 0
        scrollTargetID = nil
        quickLookError = nil
        loadingArtifactName = nil
        askAgentFeedback = nil
        showOnDeviceSummary = false
        summaryManager.clearAll()
    }

    private func cleanupAndDismiss() {
        cancelActiveQuickLook()
        resetLocalState()
        diffStore.clearAll()
        onDismiss()
    }

    private func badgeColor(for kind: GitDiffFileChangeKind) -> Color {
        switch kind {
        case .added, .untracked: return .green
        case .deleted: return .red
        case .renamed, .copied: return .accentColor
        case .modified: return .orange
        case .binary: return .secondary
        }
    }

    private func lineBackgroundColor(for kind: GitDiffLineKind) -> Color {
        switch kind {
        case .addition: return Color.green.opacity(0.12)
        case .deletion: return Color.red.opacity(0.12)
        case .context: return Color.clear
        case .noNewline: return Color(nsColor: .controlBackgroundColor)
        }
    }

    private func gutterTextColor(for kind: GitDiffLineKind) -> Color {
        switch kind {
        case .addition: return .green
        case .deletion: return .red
        case .context, .noNewline: return .secondary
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
}
#endif
