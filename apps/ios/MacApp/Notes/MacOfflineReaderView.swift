#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Offline Notes & Knowledge Studio Reader (`PA-423`, mirrors iOS `PA-352`
/// `OfflineReaderView`).
///
/// Backed strictly by opt-in `OfflineNotesCache` (default OFF, 50 notes / 10 MiB LRU per
/// server, `0600`/`0700` POSIX permissions, `isExcludedFromBackup = true`) and
/// `OfflineStudySyncQueue` (`PATCH .../learning/mastery` with `baseVersion` conflict awareness)
/// plus `OfflineCaptureQueueStore` for appending offline quick study notes.
///
/// Strictly gated by `AppLockPolicy` and dismissed/cleared immediately on lock, logout,
/// server switch, delete, or turning the opt-in cache toggle OFF.
public struct MacOfflineReaderView: View {
    private enum FilterTab: String, CaseIterable, Identifiable {
        case all = "All Notes"
        case lessons = "Study Lessons"

        var id: String { rawValue }
    }

    @ObservedObject var appState: MacAppState
    @ObservedObject var notesStore: MacOfflineNotesStore
    @ObservedObject private var summaryManager = MacOnDeviceSummaryManager.shared

    public let profile: ServerProfile?
    public let onOpenInWebView: ((String) -> Void)?
    public let onStartFlashcardStudy: ((MacFlashcardStudyRequest) -> Void)?
    public let onDismiss: () -> Void

    @State private var filterTab: FilterTab = .all
    @State private var searchQuery: String = ""
    @State private var selectedNoteID: String?
    @State private var quickNoteDraft: String = ""
    @State private var quickNoteStatus: String?
    @State private var checkedChecklistLines: [String: Set<Int>] = [:]
    @State private var showOnDeviceSummary: Bool = false

    public init(
        appState: MacAppState,
        notesStore: MacOfflineNotesStore,
        profile: ServerProfile?,
        onOpenInWebView: ((String) -> Void)? = nil,
        onStartFlashcardStudy: ((MacFlashcardStudyRequest) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.notesStore = notesStore
        self.profile = profile
        self.onOpenInWebView = onOpenInWebView
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onDismiss = onDismiss
    }

    private var filteredNotes: [OfflineCachedNote] {
        guard MacOfflineCachePolicy.canPresentOfflineReader(
            isLocked: appState.isLocked,
            isCacheEnabled: notesStore.isEnabled
        ) else {
            return []
        }
        let base = filterTab == .lessons
            ? notesStore.cachedNotes.filter(\.isStudyLesson)
            : notesStore.cachedNotes
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return base }
        return base.filter { note in
            note.title.localizedCaseInsensitiveContains(q)
                || note.path.localizedCaseInsensitiveContains(q)
                || (note.trackTitle?.localizedCaseInsensitiveContains(q) ?? false)
                || (note.vaultName?.localizedCaseInsensitiveContains(q) ?? false)
        }
    }

    private var selectedNote: OfflineCachedNote? {
        guard !appState.isLocked, notesStore.isEnabled else { return nil }
        if let selectedNoteID,
           let match = notesStore.cachedNotes.first(where: { $0.id == selectedNoteID }) {
            return match
        }
        return filteredNotes.first
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked {
                lockedState
            } else if !notesStore.isEnabled {
                disabledCacheState
            } else {
                HStack(spacing: 0) {
                    sidebarPane
                        .frame(width: 296)
                    Divider()
                    if let note = selectedNote, let profile {
                        noteDetailPane(note: note, profile: profile)
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        emptyDetailState
                    }
                }
            }
        }
        .frame(minWidth: 860, idealWidth: 1020, minHeight: 560, idealHeight: 680)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macOfflineReader.sheet")
        .onAppear {
            guard !appState.isLocked else {
                onDismiss()
                return
            }
            notesStore.refresh(for: profile)
            if selectedNoteID == nil {
                selectedNoteID = notesStore.cachedNotes.first?.id
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                clearTransientState()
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
            onDismiss()
        }
        .onChange(of: notesStore.isEnabled) { _, enabled in
            if !enabled {
                clearTransientState()
            }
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

    private func clearTransientState() {
        searchQuery = ""
        selectedNoteID = nil
        quickNoteDraft = ""
        quickNoteStatus = nil
        checkedChecklistLines.removeAll()
        showOnDeviceSummary = false
        summaryManager.clearAll()
    }

    // MARK: - Header Bar

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "book.closed.fill")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            VStack(alignment: .leading, spacing: 1) {
                Text("Offline Reader")
                    .font(.headline)
                if notesStore.isEnabled {
                    Text(MacOfflineCachePolicy.formatUsageSummary(stats: notesStore.stats))
                        .font(.caption)
                        .foregroundStyle(.secondary)
                } else {
                    Text("Offline caching is off")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Spacer()

            if let onStartFlashcardStudy, notesStore.isEnabled, !notesStore.cachedNotes.isEmpty {
                Button {
                    guard !appState.isLocked else { return }
                    let req: MacFlashcardStudyRequest
                    if let active = selectedNote {
                        req = MacNotesPolicy.flashcardRequest(from: active)
                    } else {
                        req = MacFlashcardStudyRequest(vaultName: "Offline Study")
                    }
                    onStartFlashcardStudy(req)
                } label: {
                    Label("Flashcards", systemImage: "rectangle.stack.fill")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked)
                .accessibilityIdentifier("macOfflineReader.studyFlashcardsButton")
            }

            if notesStore.isEnabled, let profile,
               notesStore.pendingMasteryCount > 0 || appState.pendingCaptureCount > 0 {
                Button {
                    Task { @MainActor in
                        await notesStore.flushStudySyncQueue(for: profile, isLocked: appState.isLocked)
                        await appState.flushOfflineCaptures(for: profile)
                    }
                } label: {
                    if notesStore.isFlushingStudySync || appState.isFlushingCaptures {
                        ProgressView().controlSize(.mini)
                    } else {
                        Label("Sync Now", systemImage: "arrow.triangle.2.circlepath")
                            .font(.caption.weight(.semibold))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(appState.isLocked || notesStore.isFlushingStudySync || appState.isFlushingCaptures)
                .accessibilityIdentifier("macOfflineReader.syncNowButton")
            }

            Button("Done", action: onDismiss)
                .keyboardShortcut(.escape, modifiers: [])
                .accessibilityIdentifier("macOfflineReader.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    // MARK: - Left Cached Notes Sidebar

    private var sidebarPane: some View {
        VStack(spacing: 0) {
            Picker("Filter", selection: $filterTab) {
                ForEach(FilterTab.allCases) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 12)
            .padding(.top, 10)
            .padding(.bottom, 8)
            .accessibilityIdentifier("macOfflineReader.filterPicker")

            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("Filter cached notes…", text: $searchQuery)
                    .textFieldStyle(.plain)
                    .font(.subheadline)
                    .accessibilityIdentifier("macOfflineReader.searchField")
                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
            .padding(.horizontal, 12)
            .padding(.bottom, 8)

            if notesStore.pendingMasteryCount > 0 || notesStore.conflictMasteryCount > 0 || appState.pendingCaptureCount > 0 {
                syncBanner
            }

            Divider()

            if filteredNotes.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: filterTab == .lessons ? "graduationcap" : "book.closed")
                        .font(.system(size: 28))
                        .foregroundStyle(.secondary)
                    Text(filterTab == .lessons ? "No cached lessons yet" : "No cached notes yet")
                        .font(.subheadline.weight(.semibold))
                    Text("Open Markdown notes or Knowledge Studio lessons while online to cache them here.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                }
                .padding(20)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List(filteredNotes, selection: $selectedNoteID) { note in
                    noteListRow(note)
                        .tag(note.id)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            selectedNoteID = note.id
                            notesStore.markNoteRead(note, for: profile)
                        }
                }
                .listStyle(.sidebar)
            }
        }
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private var syncBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: notesStore.conflictMasteryCount > 0 ? "exclamationmark.triangle.fill" : "arrow.triangle.2.circlepath")
                .font(.caption)
                .foregroundStyle(notesStore.conflictMasteryCount > 0 ? .orange : .accentColor)
            VStack(alignment: .leading, spacing: 1) {
                if notesStore.conflictMasteryCount > 0 {
                    Text("\(notesStore.conflictMasteryCount) mastery conflict\(notesStore.conflictMasteryCount == 1 ? "" : "s") need review")
                        .font(.caption.weight(.semibold))
                } else {
                    let total = notesStore.pendingMasteryCount + appState.pendingCaptureCount
                    Text("\(total) offline update\(total == 1 ? "" : "s") queued")
                        .font(.caption.weight(.semibold))
                }
                if let msg = notesStore.lastStudySyncMessage {
                    Text(msg)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 4)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background((notesStore.conflictMasteryCount > 0 ? Color.orange : Color.accentColor).opacity(0.10))
    }

    private func noteListRow(_ note: OfflineCachedNote) -> some View {
        let pending = pendingUpdateFor(note: note)
        return VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(note.title)
                    .font(.subheadline.weight(.medium))
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let pending {
                    Text(pending.status == .conflict ? "Conflict" : "Queued")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(pending.status == .conflict ? Color.orange : Color.accentColor, in: Capsule())
                }
            }

            HStack(spacing: 5) {
                if let vaultName = note.vaultName, !vaultName.isEmpty {
                    Text(vaultName)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(Color.accentColor)
                        .lineLimit(1)
                    Text("·").font(.caption2).foregroundStyle(.secondary)
                }
                Text(note.path)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            let displayedMastery = pending?.mastery ?? note.mastery
            let displayedNext = pending?.nextReview ?? note.nextReview
            if let mastery = displayedMastery {
                HStack(spacing: 5) {
                    Label("L\(mastery) \(OfflineCachedNote.masteryDisplayName(for: mastery))", systemImage: "graduationcap.fill")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(mastery >= 3 ? Color.green : Color.accentColor)
                    if let displayedNext {
                        Text("· \(displayedNext)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .padding(.vertical, 2)
    }

    // MARK: - Detail Pane

    private func noteDetailPane(note: OfflineCachedNote, profile: ServerProfile) -> some View {
        let pending = pendingUpdateFor(note: note)
        return ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(note.title)
                        .font(.title.weight(.bold))
                        .textSelection(.enabled)

                    HStack(spacing: 8) {
                        if let vaultName = note.vaultName, !vaultName.isEmpty {
                            Text(vaultName)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color.accentColor)
                        }
                        Text(note.path)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if let trackTitle = note.trackTitle ?? note.track {
                            Label(trackTitle, systemImage: "map")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }

                    HStack(spacing: 8) {
                        if let onStartFlashcardStudy {
                            Button {
                                guard !appState.isLocked else { return }
                                onStartFlashcardStudy(MacNotesPolicy.flashcardRequest(from: note))
                            } label: {
                                Label("Study Flashcards", systemImage: "rectangle.stack.fill")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .accessibilityIdentifier("macOfflineReader.studyNoteButton")
                        }

                        if summaryManager.shouldShowAction(isLocked: appState.isLocked),
                           note.markdown.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars {
                            Button {
                                guard AppLockPolicy.allowsOnDeviceSummary(isLocked: appState.isLocked) else { return }
                                if summaryManager.summarize(
                                    rawText: note.markdown,
                                    kind: .voiceNote,
                                    sourceTitle: note.title,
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
                            .accessibilityIdentifier("macOfflineReader.summarizeButton")
                        }

                        if let onOpenInWebView {
                            Button {
                                guard !appState.isLocked else { return }
                                let route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                                    vaultID: note.vaultId,
                                    notePath: note.path,
                                    hostID: note.hostId
                                )
                                onOpenInWebView(route)
                                onDismiss()
                            } label: {
                                Label("Full Editor / Ink", systemImage: "safari")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .accessibilityIdentifier("macOfflineReader.openFullEditorButton")
                        }
                    }
                }

                if note.truncated {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle.fill")
                            .foregroundStyle(.orange)
                        Text("Long note truncated to fit offline cache limits. Reconnect to view the full file.")
                            .font(.caption)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
                }

                studyMasteryCard(note: note, profile: profile, pendingUpdate: pending)

                MacNoteMarkdownView(
                    markdown: offlineMarkdownWithLocalChecklistOverrides(for: note),
                    isInteractiveCheckboxesEnabled: !appState.isLocked,
                    isLocked: appState.isLocked,
                    onToggleCheckbox: { line in
                        var set = checkedChecklistLines[note.id] ?? []
                        if set.contains(line) {
                            set.remove(line)
                        } else {
                            set.insert(line)
                        }
                        checkedChecklistLines[note.id] = set
                    },
                    onTapWikilink: { rawInner in
                        let entries = NativeVaultTreeBuilder.syntheticEntries(
                            from: notesStore.cachedNotes,
                            vaultID: note.vaultId,
                            hostID: note.hostId
                        )
                        if case .resolved(let targetPath, _, _, _, _, _) = NativeWikilinkResolver.resolve(
                            inner: rawInner,
                            entries: entries,
                            sourcePath: note.path
                        ),
                           let match = notesStore.cachedNotes.first(where: {
                               $0.vaultId == note.vaultId && $0.hostId == note.hostId && $0.path == targetPath
                           }) {
                            selectedNoteID = match.id
                            notesStore.markNoteRead(match, for: profile)
                        }
                    }
                )
                .padding(18)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(nsColor: .separatorColor), lineWidth: 1))

                appendQuickNoteCard(note: note, profile: profile)
            }
            .padding(20)
            .frame(maxWidth: 820, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
    }

    private func studyMasteryCard(
        note: OfflineCachedNote,
        profile: ServerProfile,
        pendingUpdate: QueuedMasteryUpdate?
    ) -> some View {
        let displayedMastery = pendingUpdate?.mastery ?? note.mastery
        let displayedNext = pendingUpdate?.nextReview ?? note.nextReview
        let currentMastery = displayedMastery ?? 0
        let hasValidVersion = MacOfflineCachePolicy.validatedBaseVersion(
            cachedVersion: notesStore.cache.cachedVersion(
                forServerID: profile.id.uuidString,
                hostId: note.hostId,
                vaultId: note.vaultId,
                path: note.path
            ),
            fallbackNoteVersion: note.version
        ) != nil

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Study Mastery & Review", systemImage: "graduationcap.fill")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if let pendingUpdate {
                    Text(pendingUpdate.status == .conflict ? "Version Conflict" : "Pending Sync")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(pendingUpdate.status == .conflict ? Color.orange : Color.accentColor, in: Capsule())
                }
            }

            if let pendingUpdate, pendingUpdate.status == .conflict {
                VStack(alignment: .leading, spacing: 8) {
                    Text(pendingUpdate.lastError ?? "This note changed on the server before your offline mastery update synced.")
                        .font(.caption)
                    Text(
                        "Pending local edit: L\(pendingUpdate.mastery) \(OfflineCachedNote.masteryDisplayName(for: pendingUpdate.mastery))"
                        + (pendingUpdate.nextReview.map { " · Review \($0)" } ?? "")
                    )
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)

                    HStack(spacing: 8) {
                        Button("Apply Mine") {
                            if notesStore.resolveConflictApplyMine(id: pendingUpdate.id, profile: profile) {
                                Task { @MainActor in
                                    await notesStore.flushStudySyncQueue(for: profile, isLocked: appState.isLocked)
                                }
                            }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .accessibilityIdentifier("macOfflineReader.applyMineConflictButton")

                        Button("Discard Mine", role: .destructive) {
                            notesStore.discardStudyUpdate(id: pendingUpdate.id, profile: profile)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .accessibilityIdentifier("macOfflineReader.discardConflictButton")
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 8))
            }

            if !hasValidVersion {
                Text("This cached note is missing a version hash. Re-open it while online before updating mastery.")
                    .font(.caption2)
                    .foregroundStyle(.orange)
            }

            HStack(spacing: 6) {
                ForEach(0...4, id: \.self) { level in
                    let selected = displayedMastery == level
                    Button {
                        let today = StudyCardScheduler.formatLocalISODate()
                        let nextDate = displayedNext ?? StudyCardScheduler.addDays(
                            Self.suggestedReviewIntervalDays(for: level),
                            to: today
                        )
                        _ = notesStore.queueMasteryUpdate(
                            for: note,
                            profile: profile,
                            mastery: level,
                            lastReviewed: today,
                            nextReview: nextDate
                        )
                    } label: {
                        VStack(spacing: 2) {
                            Text("L\(level)")
                                .font(.caption.weight(.bold))
                            Text(OfflineCachedNote.masteryDisplayName(for: level))
                                .font(.caption2)
                                .lineLimit(1)
                        }
                        .foregroundStyle(selected ? Color.white : Color.primary)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                        .background(
                            selected ? Color.accentColor : Color(nsColor: .controlBackgroundColor),
                            in: RoundedRectangle(cornerRadius: 8)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(!hasValidVersion || appState.isLocked)
                    .accessibilityIdentifier("macOfflineReader.masteryButton.\(level)")
                }
            }

            HStack(spacing: 8) {
                Text("Next review: \(displayedNext ?? "Not scheduled")")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer()
                ForEach([3, 7, 14, 30], id: \.self) { days in
                    Button("+\(days)d") {
                        let today = StudyCardScheduler.formatLocalISODate()
                        let next = StudyCardScheduler.addDays(days, to: today)
                        _ = notesStore.queueMasteryUpdate(
                            for: note,
                            profile: profile,
                            mastery: currentMastery,
                            lastReviewed: today,
                            nextReview: next
                        )
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .disabled(!hasValidVersion || appState.isLocked)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
    }

    private func appendQuickNoteCard(note: OfflineCachedNote, profile: ServerProfile) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("Append Quick Study Note (Offline Queue)", systemImage: "square.and.pencil")
                .font(.subheadline.weight(.semibold))

            TextEditor(text: $quickNoteDraft)
                .font(.body)
                .frame(minHeight: 68, maxHeight: 130)
                .padding(6)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
                .accessibilityIdentifier("macOfflineReader.quickNoteEditor")

            HStack {
                if let quickNoteStatus {
                    Text(quickNoteStatus)
                        .font(.caption)
                        .foregroundStyle(.green)
                }
                Spacer()
                Button {
                    appendOfflineQuickNote(for: note, profile: profile)
                } label: {
                    Label("Queue to Daily Note", systemImage: "tray.and.arrow.up")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(quickNoteDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || appState.isLocked)
                .accessibilityIdentifier("macOfflineReader.queueNoteButton")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(nsColor: .separatorColor), lineWidth: 1))
    }

    private func pendingUpdateFor(note: OfflineCachedNote) -> QueuedMasteryUpdate? {
        notesStore.pendingStudyUpdates.first {
            $0.vaultId == note.vaultId && $0.path == note.path && $0.hostId == note.hostId
        }
    }

    private func offlineMarkdownWithLocalChecklistOverrides(for note: OfflineCachedNote) -> String {
        guard let toggled = checkedChecklistLines[note.id], !toggled.isEmpty else {
            return note.markdown
        }
        var current = note.markdown
        let parsed = NativeNoteMarkdownParser.parse(current)
        for block in parsed.blocks {
            if case .checklistItem(let line, _, let checked, _, _) = block, toggled.contains(line) {
                current = NativeNoteMarkdownParser.spliceChecklistStatus(
                    in: current,
                    line: line,
                    statusChar: checked ? " " : "x"
                )
            }
        }
        return current
    }

    private func appendOfflineQuickNote(for note: OfflineCachedNote, profile: ServerProfile) {
        let trimmed = quickNoteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !appState.isLocked else { return }
        let formatted = "**[\(note.title)]** \(trimmed)"
        let draft = CaptureDraft(
            profileID: profile.id,
            hostID: note.hostId,
            vaultID: note.vaultId,
            destination: .dailyNote,
            text: formatted,
            originSerialized: profile.origin?.serialized,
            serverLabel: profile.name
        )
        let result = appState.queueStore.enqueue(draft)
        appState.refreshCaptureCounts()
        switch result {
        case .enqueued, .deduplicated:
            quickNoteDraft = ""
            quickNoteStatus = "Queued — will sync on reconnect."
        case .rejected(let reason):
            quickNoteStatus = reason.localizedDescription
        }
    }

    private var emptyDetailState: some View {
        VStack(spacing: 10) {
            Image(systemName: "book.pages")
                .font(.system(size: 34))
                .foregroundStyle(.secondary)
            Text("Select a cached note to read offline")
                .font(.headline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var disabledCacheState: some View {
        VStack(spacing: 12) {
            Image(systemName: "externaldrive.badge.xmark")
                .font(.system(size: 38))
                .foregroundStyle(.secondary)
            Text("Offline Note Caching Is Off")
                .font(.title3.weight(.bold))
            Text("Enable \"Cache Recent Notes Offline\" in Settings (⌘,) to cache up to 50 recently opened Markdown notes (10 MiB LRU per server) with 0600 permissions and backup exclusion. Cached notes wipe immediately when disabled or logged out.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 460)
            Button("Done", action: onDismiss)
                .buttonStyle(.borderedProminent)
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("macOfflineReader.disabledState")
    }

    private var lockedState: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.title)
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to open Offline Reader.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private static func suggestedReviewIntervalDays(for mastery: Int) -> Int {
        switch mastery {
        case 0, 1: return 1
        case 2: return 3
        case 3: return 7
        default: return 14
        }
    }
}
#endif
