#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Native Document Workspaces Browser (`PA-402`).
///
/// Backed by existing `/api/doc-workspaces*` endpoints: supports folder navigation,
/// instant local + server full-text search, 1-tap preview of PDFs, Office docs,
/// spreadsheets, and images in `QuickLookPresenter` (with Apple Pencil Markup on
/// PDFs & images and per-preview temp-dir wipe on dismiss/lock), plus a structured
/// inline fallback viewer for extracted spreadsheet grids & text previews.
public struct NativeDocWorkspacesView: View {
    @ObservedObject public var docsStore: NativeDocWorkspacesStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile
    public let workspaceID: String
    public let workspaceName: String
    public let hostID: String?
    public let isEmbeddedInWideFrame: Bool
    public let onOpenWebHome: (() -> Void)?

    @State private var activeQuickLookHandle: QuickLookPresentationHandle?
    @State private var presenterViewController: UIViewController?
    @State private var quickLookError: String?
    @State private var isOpeningQuickLook: Bool = false

    public init(
        docsStore: NativeDocWorkspacesStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        workspaceID: String,
        workspaceName: String,
        hostID: String? = nil,
        isEmbeddedInWideFrame: Bool = false,
        onOpenWebHome: (() -> Void)? = nil
    ) {
        self.docsStore = docsStore
        self.appLock = appLock
        self.profile = profile
        self.workspaceID = workspaceID
        self.workspaceName = workspaceName
        self.hostID = hostID
        self.isEmbeddedInWideFrame = isEmbeddedInWideFrame
        self.onOpenWebHome = onOpenWebHome
    }

    public var body: some View {
        VStack(spacing: 0) {
            if appLock.isLocked {
                Color.clear
            } else {
                searchHeaderBar

                if !docsStore.currentFolderPath.isEmpty && docsStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    breadcrumbBar
                }

                if let err = quickLookError ?? docsStore.errorMessage {
                    HStack(spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(PocketTheme.warn)
                        Text(err)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.text)
                        Spacer()
                        Button {
                            quickLookError = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(PocketTheme.warn.opacity(0.12))
                    .accessibilityIdentifier("docWorkspaces.errorBanner")
                }

                if docsStore.isLoadingFiles && docsStore.allEntries.isEmpty {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("Loading documents…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if !docsStore.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    searchResultsBody
                } else {
                    folderEntriesList
                }
            }
        }
        .background(PocketTheme.elevated)
        .background(
            DocWorkspacePresenterAnchor { controller in
                presenterViewController = controller
            }
            .frame(width: 1, height: 1)
            .allowsHitTesting(false)
        )
        .navigationTitle(docsStore.activeWorkspace?.name ?? workspaceName)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if isOpeningQuickLook {
                    ProgressView().controlSize(.small)
                }
                Button {
                    guard !appLock.isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    Task {
                        await docsStore.openWorkspace(
                            profile: profile,
                            workspaceID: workspaceID,
                            workspaceName: workspaceName,
                            hostID: hostID
                        )
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .accessibilityLabel("Refresh Document Workspace")
                .accessibilityIdentifier("docWorkspaces.refreshButton")

                if let onOpenWebHome {
                    Button {
                        onOpenWebHome()
                    } label: {
                        Image(systemName: "safari")
                    }
                    .accessibilityLabel("Open in Web View")
                }
            }
        }
        .preferredColorScheme(isEmbeddedInWideFrame ? nil : .light)
        .accessibilityIdentifier("docWorkspaces.browserView")
        .task(id: "\(ObjectIdentifier(docsStore)):\(profile.id.uuidString):\(hostID ?? "local"):\(workspaceID)") {
            guard !appLock.isLocked else { return }
            await docsStore.openWorkspace(
                profile: profile,
                workspaceID: workspaceID,
                workspaceName: workspaceName,
                hostID: hostID
            )
        }
        .onChange(of: docsStore.searchQuery) { _, _ in
            docsStore.scheduleSearch(profile: profile)
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                cancelActiveQuickLook(reason: .locked)
                docsStore.setLocked(true)
            }
        }
        .onDisappear {
            cancelActiveQuickLook(reason: .dismissed)
        }
        .sheet(isPresented: Binding(
            get: { docsStore.activeInlinePreview != nil && !appLock.isLocked },
            set: { if !$0 { docsStore.dismissInlinePreview() } }
        )) {
            if let preview = docsStore.activeInlinePreview {
                inlinePreviewSheet(preview)
            }
        }
    }

    // MARK: - Search & Breadcrumbs

    private var searchHeaderBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.footnote)
                .foregroundStyle(PocketTheme.textDim)
            TextField("Search PDFs, sheets, docs…", text: $docsStore.searchQuery)
                .font(.subheadline)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .accessibilityIdentifier("docWorkspaces.searchField")
            if docsStore.isSearching {
                ProgressView().controlSize(.mini)
            } else if !docsStore.searchQuery.isEmpty {
                Button {
                    docsStore.searchQuery = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.footnote)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(PocketTheme.border, lineWidth: 1))
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(PocketTheme.elevated)
    }

    private var breadcrumbBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    docsStore.navigateToFolder("")
                } label: {
                    Label("Root", systemImage: "folder")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                }
                .buttonStyle(.plain)

                ForEach(docsStore.breadcrumbSegments, id: \.path) { crumb in
                    Image(systemName: "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                    Button {
                        docsStore.navigateToFolder(crumb.path)
                    } label: {
                        Text(crumb.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(
                                crumb.path == docsStore.currentFolderPath
                                    ? PocketTheme.text
                                    : PocketTheme.accent
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 6)
        }
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .bottom)
    }

    // MARK: - Folder Entries List

    private var folderEntriesList: some View {
        let entries = docsStore.currentFolderEntries
        return Group {
            if entries.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: "doc.on.doc")
                        .font(.system(size: 34))
                        .foregroundStyle(PocketTheme.textDim)
                    Text("No files in this folder")
                        .font(.headline)
                        .foregroundStyle(PocketTheme.text)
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
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            docsStore.navigateUp()
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "arrow.uturn.backward")
                                    .foregroundStyle(PocketTheme.accent)
                                Text(".. (Parent folder)")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PocketTheme.accent)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("docWorkspaces.parentFolderButton")
                    }

                    ForEach(entries) { entry in
                        fileRow(entry)
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .refreshable {
                    await docsStore.openWorkspace(
                        profile: profile,
                        workspaceID: workspaceID,
                        workspaceName: workspaceName,
                        hostID: hostID
                    )
                }
            }
        }
    }

    private func fileRow(_ entry: NativeDocFileEntry) -> some View {
        Button {
            guard !appLock.isLocked else { return }
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            if entry.isDir {
                docsStore.navigateToFolder(entry.path)
            } else {
                openDocument(path: entry.path, prefersQuickLook: entry.supportsQuickLook)
            }
        } label: {
            HStack(spacing: 11) {
                Image(systemName: iconName(for: entry))
                    .font(.title3)
                    .foregroundStyle(iconTint(for: entry))
                    .frame(width: 26)

                VStack(alignment: .leading, spacing: 2) {
                    Text(entry.name)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(1)

                    if !entry.isDir {
                        HStack(spacing: 6) {
                            Text(formatByteSize(entry.size))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PocketTheme.textDim)
                            if let totalPages = entry.totalPages, totalPages > 0 {
                                Text("· \(totalPages)p")
                                    .font(.caption2)
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                            if entry.supportsMarkup {
                                Text("· Markup")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(PocketTheme.accent)
                            }
                        }
                    }
                }

                Spacer(minLength: 4)

                if entry.isDir {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.textDim)
                } else {
                    Text(entry.supportsQuickLook ? "Quick Look" : "Preview")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu {
            if !entry.isDir {
                if entry.supportsQuickLook {
                    Button {
                        openDocument(path: entry.path, prefersQuickLook: true)
                    } label: {
                        Label("Open in Quick Look", systemImage: "eye")
                    }
                }
                Button {
                    Task {
                        await docsStore.loadInlinePreview(profile: profile, path: entry.path)
                    }
                } label: {
                    Label("Extracted Text / Sheet Preview", systemImage: "doc.plaintext")
                }
            }
        }
        .accessibilityIdentifier("docWorkspaces.entry.\(entry.path)")
    }

    // MARK: - Search Results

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
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(hit.fileName)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(PocketTheme.text)
                                        .lineLimit(1)
                                    Spacer()
                                    if !hit.location.isEmpty {
                                        Text(hit.location)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(PocketTheme.accent)
                                    }
                                }
                                Text(hit.path)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(PocketTheme.textDim)
                                    .lineLimit(1)
                                if !hit.snippet.isEmpty {
                                    Text(hit.snippet)
                                        .font(.caption)
                                        .foregroundStyle(PocketTheme.text)
                                        .lineLimit(3)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("docWorkspaces.searchHit.\(hit.path)")
                    }
                }
            }
            if localMatches.isEmpty && hits.isEmpty && !docsStore.isSearching {
                Section {
                    Text("No files or passages match \"\(docsStore.searchQuery)\".")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
    }

    // MARK: - Quick Look Presentation (Per-Preview Temp Dir Wipe on Dismiss / Lock)

    private func openDocument(path: String, prefersQuickLook: Bool) {
        guard AppLockPolicy.allowsDocWorkspacesPresentation(isLocked: appLock.isLocked) else { return }
        quickLookError = nil

        guard prefersQuickLook,
              QuickLookPresenter.isSupportedOnCurrentDevice,
              let originGuard = OriginGuard(allowedURLString: profile.urlString),
              let qlRequest = NativeDocWorkspacesRequestBuilder.buildQuickLookRequest(
                  baseURLString: profile.urlString,
                  hostID: hostID,
                  workspaceID: workspaceID,
                  path: path
              ),
              let presenter = presenterViewController?.topmostDocPresenter() else {
            Task {
                await docsStore.loadInlinePreview(profile: profile, path: path)
            }
            return
        }

        cancelActiveQuickLook(reason: nil)
        isOpeningQuickLook = true
        activeQuickLookHandle = QuickLookPresenter.present(
            request: qlRequest,
            originGuard: originGuard,
            isLockedProvider: { [weak appLock] in appLock?.isLocked ?? true },
            from: presenter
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

    // MARK: - Inline Extracted Preview Sheet Fallback (Spreadsheets / Text)

    private func inlinePreviewSheet(_ preview: NativeDocFilePreview) -> some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let extractErr = preview.extractError, !extractErr.isEmpty {
                        Text(extractErr)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.warn)
                    }

                    if !preview.sheets.isEmpty {
                        ForEach(preview.sheets) { sheet in
                            VStack(alignment: .leading, spacing: 6) {
                                Text("\(sheet.name) (\(sheet.totalRows)×\(sheet.totalCols))")
                                    .font(.subheadline.weight(.bold))
                                    .foregroundStyle(PocketTheme.text)
                                ScrollView(.horizontal, showsIndicators: true) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        ForEach(Array(sheet.rows.prefix(40).enumerated()), id: \.offset) { rIdx, row in
                                            HStack(spacing: 8) {
                                                ForEach(Array(row.prefix(12).enumerated()), id: \.offset) { _, cell in
                                                    Text(cell)
                                                        .font(.caption.monospaced())
                                                        .foregroundStyle(PocketTheme.text)
                                                        .frame(minWidth: 72, alignment: .leading)
                                                        .lineLimit(1)
                                                }
                                            }
                                            .padding(.vertical, 4)
                                            .padding(.horizontal, 6)
                                            .background(rIdx == 0 ? PocketTheme.elevated : PocketTheme.background)
                                        }
                                    }
                                    .clipShape(RoundedRectangle(cornerRadius: 8))
                                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(PocketTheme.border, lineWidth: 1))
                                }
                            }
                        }
                    } else if let text = preview.text, !text.isEmpty {
                        Text(text)
                            .font(.footnote.monospaced())
                            .foregroundStyle(PocketTheme.text)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 10))
                    } else {
                        Text("No extracted preview available for this file.")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
                .padding(16)
            }
            .background(PocketTheme.elevated)
            .navigationTitle(preview.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") {
                        docsStore.dismissInlinePreview()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
        .preferredColorScheme(isEmbeddedInWideFrame ? nil : .light)
    }

    // MARK: - Formatting Helpers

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
        if entry.isDir { return PocketTheme.accent }
        let ext = NativeNotesPathPolicy.fileExtension(of: entry.path)
        switch ext {
        case "pdf": return PocketTheme.danger
        case "xlsx", "csv": return PocketTheme.ok
        case "docx": return PocketTheme.accent
        case "pptx": return PocketTheme.warn
        default: return PocketTheme.textDim
        }
    }

    private func formatByteSize(_ bytes: Int) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        let kb = Double(bytes) / 1024.0
        if kb < 1024.0 { return String(format: "%.1f KB", kb) }
        return String(format: "%.1f MB", kb / 1024.0)
    }
}

private struct DocWorkspacePresenterAnchor: UIViewControllerRepresentable {
    let onResolve: (UIViewController) -> Void

    func makeUIViewController(context: Context) -> UIViewController {
        let controller = UIViewController()
        controller.view.backgroundColor = .clear
        controller.view.isUserInteractionEnabled = false
        DispatchQueue.main.async {
            onResolve(controller)
        }
        return controller
    }

    func updateUIViewController(_ uiViewController: UIViewController, context: Context) {
        DispatchQueue.main.async {
            onResolve(uiViewController)
        }
    }
}

private extension UIViewController {
    func topmostDocPresenter() -> UIViewController {
        var top: UIViewController = self
        while let presented = top.presentedViewController, !presented.isBeingDismissed {
            top = presented
        }
        return top
    }
}
#endif
