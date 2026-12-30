#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Document Workspaces Browser (`PA-423`, mirrors iOS `PA-402`
/// `NativeDocWorkspacesView`).
///
/// Reuses `NativeDocWorkspacesStore` and `NativeDocWorkspacesClient` over existing
/// `/api/doc-workspaces*` endpoints:
/// - Works both inline inside `MacNativeHomeView`'s detail column and as a full-size sheet
/// - Folder navigation with clickable breadcrumbs, instant filename filter + debounced
///   server full-text search
/// - 1-click native macOS Quick Look (`MacQuickLookPresenter.shared`, `OriginGuard` +
///   same-origin redirect refusal + `0700`/`0600` temp dir wiped on dismiss/lock/logout)
/// - Structured inline preview sheet for extracted spreadsheets (`NativeDocPreviewSheet`)
///   and plain text
/// - Strictly gated by `AppLockPolicy` and wiped immediately on lock, logout, switch, or delete
public struct MacDocWorkspacesView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var docsStore: NativeDocWorkspacesStore

    public let profile: ServerProfile
    public let initialWorkspaceID: String?
    public let initialWorkspaceName: String?
    public let hostID: String?
    public let isPresentedAsSheet: Bool
    public let bridgeController: MacShellWindowBridgeController?
    public let onOpenWebHome: (() -> Void)?
    public let onDismissSheet: (() -> Void)?

    @State private var selectedWorkspaceID: String?
    @State private var activeQuickLookHandle: MacQuickLookPresentationHandle?
    @State private var quickLookError: String?
    @State private var isOpeningQuickLook: Bool = false

    public init(
        appState: MacAppState,
        docsStore: NativeDocWorkspacesStore,
        profile: ServerProfile,
        workspaceID: String? = nil,
        workspaceName: String? = nil,
        hostID: String? = nil,
        isPresentedAsSheet: Bool = false,
        bridgeController: MacShellWindowBridgeController? = nil,
        onOpenWebHome: (() -> Void)? = nil,
        onDismissSheet: (() -> Void)? = nil
    ) {
        self.appState = appState
        self.docsStore = docsStore
        self.profile = profile
        self.initialWorkspaceID = workspaceID
        self.initialWorkspaceName = workspaceName
        self.hostID = hostID
        self.isPresentedAsSheet = isPresentedAsSheet
        self.bridgeController = bridgeController
        self.onOpenWebHome = onOpenWebHome
        self.onDismissSheet = onDismissSheet
    }

    private var effectiveWorkspaceID: String? {
        selectedWorkspaceID ?? initialWorkspaceID ?? docsStore.activeWorkspace?.workspaceID ?? docsStore.workspaces.first?.workspaceID
    }

    private var effectiveWorkspaceName: String {
        if let active = docsStore.activeWorkspace, active.workspaceID == effectiveWorkspaceID {
            return active.name
        }
        if let id = effectiveWorkspaceID,
           let matched = docsStore.workspaces.first(where: { $0.workspaceID == id }) {
            return matched.name
        }
        return initialWorkspaceName ?? effectiveWorkspaceID ?? "Document Workspaces"
    }

    private var effectiveHostID: String? {
        if let id = effectiveWorkspaceID,
           let matched = docsStore.workspaces.first(where: { $0.workspaceID == id }) {
            return matched.hostID ?? hostID
        }
        return docsStore.activeWorkspace?.hostID ?? hostID
    }

    public var body: some View {
        VStack(spacing: 0) {
            if isPresentedAsSheet {
                headerBar
                Divider()
            }

            if appState.isLocked {
                lockedPlaceholder
            } else {
                HStack(spacing: 0) {
                    if isPresentedAsSheet && docsStore.workspaces.count > 1 {
                        workspacePickerRail
                            .frame(width: 220)
                        Divider()
                    }

                    VStack(spacing: 0) {
                        searchBar

                        if !docsStore.currentFolderPath.isEmpty
                            && docsStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            breadcrumbBar
                        }

                        if let err = quickLookError ?? docsStore.errorMessage {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(.orange)
                                Text(err)
                                    .font(.caption)
                                Spacer()
                                Button {
                                    quickLookError = nil
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption2.weight(.bold))
                                }
                                .buttonStyle(.borderless)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(Color.orange.opacity(0.12))
                            .overlay(Divider(), alignment: .bottom)
                            .accessibilityIdentifier("macDocWorkspaces.errorBanner")
                        }

                        if effectiveWorkspaceID == nil {
                            noWorkspacesState
                        } else if docsStore.isLoadingFiles && docsStore.allEntries.isEmpty {
                            VStack(spacing: 10) {
                                ProgressView()
                                Text("Loading documents…")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else if !docsStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            searchResultsBody
                        } else {
                            folderEntriesList
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macDocWorkspaces.browserView")
        .task(id: "\(profile.id.uuidString):\(hostID ?? "local"):\(initialWorkspaceID ?? "all")") {
            guard !appState.isLocked,
                  AppLockPolicy.allowsDocWorkspacesPresentation(isLocked: appState.isLocked) else {
                docsStore.setLocked(appState.isLocked)
                if isPresentedAsSheet { onDismissSheet?() }
                return
            }
            if let initialWorkspaceID {
                selectedWorkspaceID = initialWorkspaceID
                await docsStore.openWorkspace(
                    profile: profile,
                    workspaceID: initialWorkspaceID,
                    workspaceName: initialWorkspaceName ?? initialWorkspaceID,
                    hostID: hostID
                )
            } else {
                await docsStore.refreshWorkspaces(profile: profile, hostID: hostID)
                guard !Task.isCancelled, !appState.isLocked else { return }
                if let first = docsStore.workspaces.first {
                    selectedWorkspaceID = first.workspaceID
                    await docsStore.openWorkspace(
                        profile: profile,
                        workspaceID: first.workspaceID,
                        workspaceName: first.name,
                        hostID: first.hostID
                    )
                }
            }
        }
        .onChange(of: docsStore.searchQuery) { _, _ in
            guard !appState.isLocked else { return }
            docsStore.scheduleSearch(profile: profile)
        }
        .onAppear {
            registerDocWorkspaceToolbarActionsIfEmbedded()
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                cancelActiveQuickLook(reason: .locked)
                quickLookError = nil
                docsStore.setLocked(true)
                if !isPresentedAsSheet {
                    bridgeController?.clearDocWorkspaceSurfaceActions()
                }
                if isPresentedAsSheet { onDismissSheet?() }
            } else {
                registerDocWorkspaceToolbarActionsIfEmbedded()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            cancelActiveQuickLook(reason: .dismissed)
            quickLookError = nil
            if !isPresentedAsSheet {
                bridgeController?.clearDocWorkspaceSurfaceActions()
            }
            if appState.isLocked && isPresentedAsSheet {
                onDismissSheet?()
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            cancelActiveQuickLook(reason: .dismissed)
            quickLookError = nil
            if !isPresentedAsSheet {
                bridgeController?.clearDocWorkspaceSurfaceActions()
            }
            if isPresentedAsSheet { onDismissSheet?() }
        }
        .onDisappear {
            cancelActiveQuickLook(reason: .dismissed)
            if !isPresentedAsSheet {
                bridgeController?.clearDocWorkspaceSurfaceActions()
            }
        }
        .sheet(isPresented: Binding(
            get: { docsStore.activeInlinePreview != nil && !appState.isLocked },
            set: { if !$0 { docsStore.dismissInlinePreview() } }
        )) {
            if let preview = docsStore.activeInlinePreview {
                inlinePreviewSheet(preview)
            }
        }
    }

    private func registerDocWorkspaceToolbarActionsIfEmbedded() {
        guard !isPresentedAsSheet, let bridgeController else { return }
        bridgeController.docWorkspaceRefreshHandler = { [self] in
            guard !appState.isLocked else { return }
            Task { @MainActor in
                if let wsID = effectiveWorkspaceID {
                    await docsStore.openWorkspace(
                        profile: profile,
                        workspaceID: wsID,
                        workspaceName: effectiveWorkspaceName,
                        hostID: effectiveHostID
                    )
                } else {
                    await docsStore.refreshWorkspaces(profile: profile, hostID: hostID)
                }
            }
        }
    }

    // MARK: - Header & Workspace Switcher Rail

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "doc.on.doc.fill")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            VStack(alignment: .leading, spacing: 1) {
                Text(effectiveWorkspaceName)
                    .font(.headline)
                    .lineLimit(1)
                if let path = docsStore.activeWorkspace?.path, !path.isEmpty {
                    Text(path)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }

            if let h = effectiveHostID,
               let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: h) {
                MacHostColorBadgePill(badge: badge, compact: true)
            }

            Spacer()

            if isOpeningQuickLook {
                ProgressView()
                    .controlSize(.small)
            }

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    if let wsID = effectiveWorkspaceID {
                        await docsStore.openWorkspace(
                            profile: profile,
                            workspaceID: wsID,
                            workspaceName: effectiveWorkspaceName,
                            hostID: effectiveHostID
                        )
                    } else {
                        await docsStore.refreshWorkspaces(profile: profile, hostID: hostID)
                    }
                }
            } label: {
                if docsStore.isLoadingFiles || docsStore.isLoadingWorkspaces {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked)
            .help("Refresh Document Workspace")
            .accessibilityIdentifier("macDocWorkspaces.refreshButton")

            if let onOpenWebHome {
                Button {
                    onOpenWebHome()
                } label: {
                    Label("Full Web", systemImage: "safari")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
            }

            if isPresentedAsSheet, let onDismissSheet {
                Button("Done", action: onDismissSheet)
                    .keyboardShortcut(.escape, modifiers: [])
                    .accessibilityIdentifier("macDocWorkspaces.doneButton")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private var workspacePickerRail: some View {
        List(docsStore.workspaces) { ws in
            let isSelected = ws.workspaceID == effectiveWorkspaceID
            Button {
                guard !appState.isLocked else { return }
                selectedWorkspaceID = ws.workspaceID
                Task { @MainActor in
                    await docsStore.openWorkspace(
                        profile: profile,
                        workspaceID: ws.workspaceID,
                        workspaceName: ws.name,
                        hostID: ws.hostID
                    )
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "doc.on.doc.fill")
                        .font(.caption)
                        .foregroundStyle(isSelected ? Color.white : Color.accentColor)
                    Text(ws.name)
                        .font(.subheadline.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(isSelected ? Color.white : Color.primary)
                        .lineLimit(1)
                    Spacer()
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(isSelected ? Color.accentColor : Color.clear, in: RoundedRectangle(cornerRadius: 6))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .listStyle(.sidebar)
    }

    // MARK: - Search & Breadcrumbs

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.caption)
                .foregroundStyle(.secondary)
            TextField("Search PDFs, sheets, docs…", text: $docsStore.searchQuery)
                .textFieldStyle(.plain)
                .font(.subheadline)
                .accessibilityIdentifier("macDocWorkspaces.searchField")
            if docsStore.isSearching {
                ProgressView().controlSize(.mini)
            } else if !docsStore.searchQuery.isEmpty {
                Button {
                    docsStore.searchQuery = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private var breadcrumbBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button {
                    docsStore.navigateToFolder("")
                } label: {
                    Label("Root", systemImage: "folder")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.accentColor)
                }
                .buttonStyle(.plain)

                ForEach(docsStore.breadcrumbSegments, id: \.path) { crumb in
                    Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Button {
                        docsStore.navigateToFolder(crumb.path)
                    } label: {
                        Text(crumb.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(
                                crumb.path == docsStore.currentFolderPath
                                    ? Color.primary
                                    : Color.accentColor
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
        }
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.6))
        .overlay(Divider(), alignment: .bottom)
    }

    // MARK: - Folder Entries & Search Results

    private var folderEntriesList: some View {
        let entries = docsStore.currentFolderEntries
        return Group {
            if entries.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 32))
                        .foregroundStyle(.secondary)
                    Text("No files in this folder")
                        .font(.headline)
                    if !docsStore.currentFolderPath.isEmpty {
                        Button("Go Up") {
                            docsStore.navigateUp()
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    if !docsStore.currentFolderPath.isEmpty {
                        Button {
                            docsStore.navigateUp()
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "arrow.uturn.backward")
                                    .foregroundStyle(Color.accentColor)
                                Text(".. (Parent folder)")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(Color.accentColor)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("macDocWorkspaces.parentFolderButton")
                    }

                    ForEach(entries) { entry in
                        fileRow(entry)
                    }
                }
                .listStyle(.inset)
            }
        }
    }

    private func fileRow(_ entry: NativeDocFileEntry) -> some View {
        HStack(spacing: 10) {
            Button {
                guard !appState.isLocked else { return }
                if entry.isDir {
                    docsStore.navigateToFolder(entry.path)
                } else {
                    openDocument(path: entry.path, prefersQuickLook: entry.supportsQuickLook)
                }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: iconName(for: entry))
                        .font(.title3)
                        .foregroundStyle(iconTint(for: entry))
                        .frame(width: 24)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.name)
                            .font(.subheadline.weight(.medium))
                            .lineLimit(1)
                        if !entry.isDir {
                            HStack(spacing: 6) {
                                Text(MacOfflineCachePolicy.formatBytes(entry.size))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                                if let totalPages = entry.totalPages, totalPages > 0 {
                                    Text("· \(totalPages)p")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                if entry.extractStatus != "none" && entry.extractStatus != "ok" {
                                    Text("· \(entry.extractStatus)")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }

                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if entry.isDir {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
            } else {
                HStack(spacing: 6) {
                    if entry.supportsQuickLook {
                        Button {
                            openDocument(path: entry.path, prefersQuickLook: true)
                        } label: {
                            Label("Quick Look", systemImage: "eye")
                                .font(.caption2.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.mini)
                        .disabled(appState.isLocked)
                    }

                    Button {
                        Task { @MainActor in
                            await docsStore.loadInlinePreview(profile: profile, path: entry.path)
                        }
                    } label: {
                        Label("Preview", systemImage: "doc.plaintext")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(appState.isLocked)
                }
            }
        }
        .padding(.vertical, 3)
        .accessibilityIdentifier("macDocWorkspaces.entry.\(entry.path)")
    }

    private var searchResultsBody: some View {
        let localMatches = docsStore.localFilenameMatches
        let hits = docsStore.searchHits
        return List {
            if !localMatches.isEmpty {
                Section("Matching Files") {
                    ForEach(localMatches) { entry in
                        fileRow(entry)
                    }
                }
            }
            if !hits.isEmpty {
                Section("Document Content Matches") {
                    ForEach(hits) { hit in
                        Button {
                            let canQL = NativeDocWorkspacePathPolicy.supportsQuickLook(path: hit.path)
                            openDocument(path: hit.path, prefersQuickLook: canQL)
                        } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack {
                                    Text(hit.fileName)
                                        .font(.subheadline.weight(.semibold))
                                        .lineLimit(1)
                                    Spacer()
                                    if !hit.location.isEmpty {
                                        Text(hit.location)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(Color.accentColor)
                                    }
                                }
                                Text(hit.path)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                if !hit.snippet.isEmpty {
                                    Text(hit.snippet)
                                        .font(.caption)
                                        .lineLimit(3)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("macDocWorkspaces.searchHit.\(hit.path)")
                    }
                }
            }
            if localMatches.isEmpty && hits.isEmpty && !docsStore.isSearching {
                Section {
                    Text("No files or passages match \"\(docsStore.searchQuery)\".")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .listStyle(.inset)
    }

    // MARK: - Quick Look Presentation (MacQuickLookPresenter)

    private func openDocument(path: String, prefersQuickLook: Bool) {
        guard AppLockPolicy.allowsDocWorkspacesPresentation(isLocked: appState.isLocked),
              let wsID = effectiveWorkspaceID else {
            return
        }
        quickLookError = nil

        guard prefersQuickLook,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              let qlRequest = NativeDocWorkspacesRequestBuilder.buildQuickLookRequest(
                  baseURLString: profile.urlString,
                  hostID: effectiveHostID,
                  workspaceID: wsID,
                  path: path
              ) else {
            Task { @MainActor in
                await docsStore.loadInlinePreview(profile: profile, path: path)
            }
            return
        }

        cancelActiveQuickLook(reason: nil)
        isOpeningQuickLook = true
        let lockState = appState
        activeQuickLookHandle = MacQuickLookPresenter.shared.present(
            request: qlRequest,
            originGuard: originGuard,
            cookieProvider: appState.cookieProvider,
            isLockedProvider: { [weak lockState] in lockState?.isLocked ?? true },
            onPresented: {
                isOpeningQuickLook = false
            }
        ) { result in
            isOpeningQuickLook = false
            activeQuickLookHandle = nil
            if result.status == "cancelled",
               let reason = result.reason,
               reason != .unmodified && reason != .user && reason != .dismissed {
                quickLookError = "Could not open \(qlRequest.filename) in Quick Look (\(reason.rawValue))."
            }
        }
    }

    private func cancelActiveQuickLook(reason: QuickLookCancelReason?) {
        isOpeningQuickLook = false
        let handle = activeQuickLookHandle
        activeQuickLookHandle = nil
        handle?.cancelAndDismiss(notifyReason: reason)
    }

    // MARK: - Inline Extracted Preview Sheet

    private func inlinePreviewSheet(_ preview: NativeDocFilePreview) -> some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 1) {
                    Text(preview.name)
                        .font(.headline)
                    Text(preview.path)
                        .font(.caption2.monospaced())
                        .foregroundStyle(.secondary)
                }
                Spacer()
                if let text = preview.text, !text.isEmpty {
                    Button("Copy Text") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(text, forType: .string)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                Button("Done") {
                    docsStore.dismissInlinePreview()
                }
                .keyboardShortcut(.escape, modifiers: [])
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(Color(nsColor: .controlBackgroundColor))

            Divider()

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let extractErr = preview.extractError, !extractErr.isEmpty {
                        Text(extractErr)
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }

                    if !preview.sheets.isEmpty {
                        ForEach(preview.sheets) { sheet in
                            VStack(alignment: .leading, spacing: 6) {
                                Text("\(sheet.name) (\(sheet.totalRows)×\(sheet.totalCols))")
                                    .font(.subheadline.weight(.bold))
                                ScrollView(.horizontal, showsIndicators: true) {
                                    VStack(alignment: .leading, spacing: 1) {
                                        ForEach(Array(sheet.rows.prefix(60).enumerated()), id: \.offset) { rIdx, row in
                                            HStack(spacing: 8) {
                                                ForEach(Array(row.prefix(16).enumerated()), id: \.offset) { _, cell in
                                                    Text(cell)
                                                        .font(.caption.monospaced())
                                                        .frame(minWidth: 84, alignment: .leading)
                                                        .lineLimit(1)
                                                        .textSelection(.enabled)
                                                }
                                            }
                                            .padding(.vertical, 4)
                                            .padding(.horizontal, 8)
                                            .background(
                                                rIdx == 0
                                                    ? Color(nsColor: .controlBackgroundColor)
                                                    : Color(nsColor: .textBackgroundColor)
                                            )
                                        }
                                    }
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
                                }
                            }
                        }
                    } else if let text = preview.text, !text.isEmpty {
                        Text(text)
                            .font(.system(size: 12.5, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(14)
                            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
                    } else {
                        Text("No extracted preview available for this file.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(18)
            }
        }
        .frame(minWidth: 620, idealWidth: 740, minHeight: 460, idealHeight: 580)
    }

    // MARK: - Empty / Locked States & Formatting

    private var noWorkspacesState: some View {
        VStack(spacing: 10) {
            Image(systemName: "doc.on.doc")
                .font(.system(size: 34))
                .foregroundStyle(.secondary)
            Text(docsStore.isLoadingWorkspaces ? "Loading document workspaces…" : "No document workspaces configured")
                .font(.headline)
            Text("Add a Document Workspace in PocketAgent settings to browse PDFs, Office docs, and spreadsheets natively.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.title)
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to browse Document Workspaces.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func iconName(for entry: NativeDocFileEntry) -> String {
        if entry.isDir { return "folder.fill" }
        let ext = NativeNotesPathPolicy.fileExtension(of: entry.path)
        switch ext {
        case "pdf": return "doc.richtext.fill"
        case "xlsx", "csv": return "tablecells.fill"
        case "docx": return "doc.text.fill"
        case "pptx": return "rectangle.on.rectangle.angled"
        case "png", "jpg", "jpeg", "webp", "gif", "heic": return "photo.fill"
        case "md", "markdown": return "doc.plaintext.fill"
        default: return "doc.fill"
        }
    }

    private func iconTint(for entry: NativeDocFileEntry) -> Color {
        if entry.isDir { return .accentColor }
        let ext = NativeNotesPathPolicy.fileExtension(of: entry.path)
        switch ext {
        case "pdf": return .red
        case "xlsx", "csv": return .green
        case "docx": return .accentColor
        case "pptx": return .orange
        default: return .secondary
        }
    }
}
#endif
