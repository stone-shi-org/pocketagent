#if canImport(UIKit)
import Foundation
import PocketAgentCore
import SwiftUI

/// Native SwiftUI Markdown Reader & Knowledge Studio Study Checklist (`PA-352`)
/// for reading opt-in cached notes while offline, updating mastery/review schedules
/// via `OfflineStudySyncQueue`, and appending quick study notes via `OfflineCaptureQueueStore`.
///
/// Strictly gated by App Lock: dismissed immediately on lock and renders nothing
/// readable while `appLock.isLocked` is true.
public struct OfflineReaderView: View {
    private enum FilterTab: String, CaseIterable, Identifiable {
        case all = "All Notes"
        case lessons = "Study Lessons"

        var id: String { rawValue }
    }

    @ObservedObject public var notesStore: OfflineNotesStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var sharedCoordinator = SharedContainerCoordinator.shared
    @ObservedObject private var summaryManager = OnDeviceSummaryManager.shared
    public let profile: ServerProfile?
    public let onOpenInWebView: ((String) -> Void)?
    public let onStartFlashcardStudy: ((String?, String, String?, String?) -> Void)?
    public let onDismiss: () -> Void

    @State private var filterTab: FilterTab = .all
    @State private var searchQuery: String = ""
    @State private var selectedNoteID: String?
    @State private var quickNoteDraft: String = ""
    @State private var quickNoteStatus: String?
    @State private var checkedChecklistLines: [String: Set<Int>] = [:]
    @State private var showingSummarySheet = false

    public init(
        notesStore: OfflineNotesStore = .shared,
        appLock: AppLockManager,
        profile: ServerProfile?,
        onOpenInWebView: ((String) -> Void)? = nil,
        onStartFlashcardStudy: ((String?, String, String?, String?) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.notesStore = notesStore
        self.appLock = appLock
        self.profile = profile
        self.onOpenInWebView = onOpenInWebView
        self.onStartFlashcardStudy = onStartFlashcardStudy
        self.onDismiss = onDismiss
    }

    private var filteredNotes: [OfflineCachedNote] {
        guard !appLock.isLocked else { return [] }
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
        guard !appLock.isLocked else { return nil }
        if let selectedNoteID, let found = notesStore.cachedNotes.first(where: { $0.id == selectedNoteID }) {
            return found
        }
        return filteredNotes.first
    }

    public var body: some View {
        NavigationSplitView {
            sidebarContent
                .navigationTitle("Offline Reader")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    if let onStartFlashcardStudy, !notesStore.cachedNotes.isEmpty {
                        ToolbarItem(placement: .topBarLeading) {
                            Button {
                                guard !appLock.isLocked else { return }
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                let active = selectedNote
                                onStartFlashcardStudy(
                                    active?.vaultId,
                                    active?.vaultName ?? "Offline Study",
                                    active?.hostId,
                                    active?.path
                                )
                            } label: {
                                Label("Flashcards", systemImage: "rectangle.stack.fill")
                                    .font(.caption.weight(.semibold))
                            }
                            .accessibilityIdentifier("offlineReader.studyFlashcardsButton")
                        }
                    }

                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done", action: onDismiss)
                            .fontWeight(.semibold)
                            .accessibilityIdentifier("offlineReader.doneButton")
                    }
                }
        } detail: {
            if let note = selectedNote, let profile {
                noteDetailView(note: note, profile: profile)
            } else {
                emptyDetailState
            }
        }
        .preferredColorScheme(.light)
        .onAppear {
            notesStore.refresh(for: profile)
            if selectedNoteID == nil {
                selectedNoteID = notesStore.cachedNotes.first?.id
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                showingSummarySheet = false
                summaryManager.clearAll()
                onDismiss()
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
        .accessibilityIdentifier("offlineReader.container")
    }

    private var sidebarContent: some View {
        VStack(spacing: 0) {
            Picker("Filter", selection: $filterTab) {
                ForEach(FilterTab.allCases) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .accessibilityIdentifier("offlineReader.filterPicker")

            if notesStore.pendingMasteryCount > 0 || notesStore.conflictMasteryCount > 0 || sharedCoordinator.pendingCaptureCount > 0 {
                syncStatusBanner
            }

            if filteredNotes.isEmpty {
                VStack(spacing: 10) {
                    Image(systemName: filterTab == .lessons ? "graduationcap" : "book.closed")
                        .font(.system(size: 32))
                        .foregroundStyle(PocketTheme.textDim)
                    Text(filterTab == .lessons ? "No cached lessons yet" : "No cached notes yet")
                        .font(.headline)
                        .foregroundStyle(PocketTheme.text)
                    Text("Open Markdown notes or Knowledge Studio lessons while online with \"Cache Recent Notes Offline\" enabled to read and study them offline.")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                        .multilineTextAlignment(.center)
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(PocketTheme.elevated)
            } else {
                List(filteredNotes, selection: $selectedNoteID) { note in
                    noteListRow(note)
                        .tag(note.id)
                        .onTapGesture {
                            selectedNoteID = note.id
                            notesStore.markNoteRead(note, for: profile)
                        }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .background(PocketTheme.elevated)
                .searchable(text: $searchQuery, prompt: "Filter cached notes")
            }
        }
        .background(PocketTheme.elevated)
    }

    private var syncStatusBanner: some View {
        HStack(spacing: 10) {
            Image(systemName: notesStore.conflictMasteryCount > 0 ? "exclamationmark.triangle.fill" : "arrow.triangle.2.circlepath")
                .foregroundStyle(notesStore.conflictMasteryCount > 0 ? PocketTheme.warn : PocketTheme.accent)
            VStack(alignment: .leading, spacing: 2) {
                if notesStore.conflictMasteryCount > 0 {
                    Text("\(notesStore.conflictMasteryCount) mastery conflict\(notesStore.conflictMasteryCount == 1 ? "" : "s") need review")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                } else {
                    let totalQueued = notesStore.pendingMasteryCount + sharedCoordinator.pendingCaptureCount
                    Text("\(totalQueued) offline update\(totalQueued == 1 ? "" : "s") queued")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                }
                if let msg = notesStore.lastStudySyncMessage {
                    Text(msg)
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 4)
            if notesStore.isFlushingStudySync || sharedCoordinator.isFlushingCaptures {
                ProgressView().controlSize(.small)
            } else if let profile {
                Button("Sync") {
                    Task {
                        await notesStore.flushStudySyncQueue(for: profile, isLocked: appLock.isLocked)
                        await sharedCoordinator.flushCaptureQueue(for: profile, forceRetry: true)
                    }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.bordered)
                .tint(PocketTheme.accent)
                .accessibilityIdentifier("offlineReader.syncNowButton")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .bottom)
    }

    private func noteListRow(_ note: OfflineCachedNote) -> some View {
        let pendingUpdate = pendingUpdateFor(note: note)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(note.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let pendingUpdate {
                    Text(pendingUpdate.status == .conflict ? "Conflict" : "Queued")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            pendingUpdate.status == .conflict ? PocketTheme.warn : PocketTheme.accent,
                            in: Capsule()
                        )
                }
            }

            HStack(spacing: 6) {
                if let vaultName = note.vaultName, !vaultName.isEmpty {
                    Text(vaultName)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(PocketTheme.accent)
                        .lineLimit(1)
                    Text("·").font(.caption2).foregroundStyle(PocketTheme.textDim)
                }
                Text(note.path)
                    .font(.caption2.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
                    .lineLimit(1)
            }

            let displayedMastery = pendingUpdate?.mastery ?? note.mastery
            let displayedNextReview = pendingUpdate?.nextReview ?? note.nextReview
            if let mastery = displayedMastery {
                HStack(spacing: 6) {
                    Label("L\(mastery) \(OfflineCachedNote.masteryDisplayName(for: mastery))", systemImage: "graduationcap.fill")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(mastery >= 3 ? PocketTheme.ok : PocketTheme.accent)
                    if let nextReview = displayedNextReview {
                        Text("Review \(nextReview)")
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func noteDetailView(note: OfflineCachedNote, profile: ServerProfile) -> some View {
        let pendingUpdate = pendingUpdateFor(note: note)

        return ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                // Header card
                VStack(alignment: .leading, spacing: 6) {
                    Text(note.title)
                        .font(.title2.weight(.bold))
                        .foregroundStyle(PocketTheme.text)
                    HStack(spacing: 8) {
                        if let vaultName = note.vaultName, !vaultName.isEmpty {
                            Text(vaultName)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                        }
                        Text(note.path)
                            .font(.caption.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                    }
                    if let trackTitle = note.trackTitle ?? note.track {
                        Label(trackTitle, systemImage: "map")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    HStack(spacing: 8) {
                        if let onOpenInWebView {
                            Button {
                                guard !appLock.isLocked else { return }
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                let route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                                    vaultID: note.vaultId,
                                    notePath: note.path,
                                    hostID: note.hostId
                                )
                                onOpenInWebView(route)
                                onDismiss()
                            } label: {
                                Label("Full Editor / Ink", systemImage: "pencil.and.scribble")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .tint(PocketTheme.accent)
                            .accessibilityIdentifier("offlineReader.openFullEditorButton")
                        }

                        if let onStartFlashcardStudy {
                            Button {
                                guard !appLock.isLocked else { return }
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                onStartFlashcardStudy(
                                    note.vaultId,
                                    note.vaultName ?? "Knowledge Studio",
                                    note.hostId,
                                    note.path
                                )
                            } label: {
                                Label("Flashcards", systemImage: "rectangle.stack.fill")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .tint(PocketTheme.accent)
                            .accessibilityIdentifier("offlineReader.studyNoteFlashcardsButton")
                        }

                        if summaryManager.shouldShowAction(isLocked: appLock.isLocked),
                           note.markdown.trimmingCharacters(in: .whitespacesAndNewlines).count >= OnDeviceSummaryConfig.minInputChars {
                            Button {
                                guard summaryManager.summarize(
                                    rawText: note.markdown,
                                    kind: .voiceNote,
                                    sourceTitle: note.title,
                                    isLocked: appLock.isLocked
                                ) else { return }
                                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                showingSummarySheet = true
                            } label: {
                                Label("Summarize", systemImage: "sparkles")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .tint(PocketTheme.accent)
                            .accessibilityIdentifier("offlineReader.summarizeNoteButton")
                        }
                    }
                }

                if note.truncated {
                    HStack(spacing: 8) {
                        Image(systemName: "info.circle")
                            .foregroundStyle(PocketTheme.warn)
                        Text("Long note truncated to fit offline cache limits. Reconnect to view the full file.")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.text)
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PocketTheme.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }

                // Knowledge Studio mastery & review study card
                studyCard(note: note, profile: profile, pendingUpdate: pendingUpdate)

                // Rendered Markdown body (headings, tables, code cards, callouts, wikilinks, offline checklists)
                NativeNoteMarkdownView(
                    markdown: offlineMarkdownWithLocalChecklistOverrides(for: note),
                    isInteractiveCheckboxesEnabled: !appLock.isLocked,
                    isLocked: appLock.isLocked,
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
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 1)
                )

                // Offline quick note append (queues into OfflineCaptureQueueStore)
                appendQuickNoteCard(note: note, profile: profile)
            }
            .padding(18)
            .frame(maxWidth: 780, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(PocketTheme.elevated)
        .navigationTitle(note.title)
        .navigationBarTitleDisplayMode(.inline)
    }

    private func studyCard(
        note: OfflineCachedNote,
        profile: ServerProfile,
        pendingUpdate: QueuedMasteryUpdate?
    ) -> some View {
        let displayedMastery = pendingUpdate?.mastery ?? note.mastery
        let displayedNextReview = pendingUpdate?.nextReview ?? note.nextReview
        let currentMastery = displayedMastery ?? 0
        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("Study Mastery & Review", systemImage: "graduationcap.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Spacer()
                if let pendingUpdate {
                    Text(pendingUpdate.status == .conflict ? "Version Conflict" : "Pending Sync")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(
                            pendingUpdate.status == .conflict ? PocketTheme.warn : PocketTheme.accent,
                            in: Capsule()
                        )
                }
            }

            if let pendingUpdate, pendingUpdate.status == .conflict {
                VStack(alignment: .leading, spacing: 8) {
                    Text(pendingUpdate.lastError ?? "This note changed on the server before your offline mastery update synced.")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.text)
                    Text(
                        "Pending local edit: L\(pendingUpdate.mastery) \(OfflineCachedNote.masteryDisplayName(for: pendingUpdate.mastery))"
                        + (pendingUpdate.nextReview.map { " · Review \($0)" } ?? "")
                    )
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                    HStack(spacing: 8) {
                        Button("Apply Mine") {
                            notesStore.resolveConflictApplyMine(id: pendingUpdate.id, profile: profile)
                            Task {
                                await notesStore.flushStudySyncQueue(for: profile, isLocked: appLock.isLocked)
                            }
                        }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.borderedProminent)
                        .tint(PocketTheme.accent)
                        .accessibilityIdentifier("offlineReader.applyMineConflictButton")

                        Button("Discard Mine", role: .destructive) {
                            notesStore.discardStudyUpdate(id: pendingUpdate.id, profile: profile)
                        }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("offlineReader.discardConflictButton")
                    }
                }
                .padding(10)
                .background(PocketTheme.warn.opacity(0.10), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(0...4, id: \.self) { level in
                        let selected = displayedMastery == level
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            let today = Self.isoDateString(for: Date())
                            let nextDate = displayedNextReview ?? Self.isoDateString(
                                for: Calendar.current.date(byAdding: .day, value: Self.suggestedReviewIntervalDays(for: level), to: Date()) ?? Date()
                            )
                            notesStore.queueMasteryUpdate(
                                for: note,
                                profile: profile,
                                mastery: level,
                                lastReviewed: today,
                                nextReview: nextDate
                            )
                        } label: {
                            VStack(spacing: 2) {
                                Text("\(level)")
                                    .font(.caption.weight(.bold))
                                Text(OfflineCachedNote.masteryDisplayName(for: level))
                                    .font(.caption2)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(selected ? .white : PocketTheme.text)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(
                                selected ? PocketTheme.accent : PocketTheme.elevated,
                                in: RoundedRectangle(cornerRadius: 9, style: .continuous)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("offlineReader.masteryButton.\(level)")
                    }
                }
            }

            HStack(spacing: 8) {
                Text("Next review: \(displayedNextReview ?? "Not scheduled")")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
                Spacer()
                ForEach([3, 7, 14, 30], id: \.self) { days in
                    Button("+\(days)d") {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        let today = Self.isoDateString(for: Date())
                        let next = Self.isoDateString(
                            for: Calendar.current.date(byAdding: .day, value: days, to: Date()) ?? Date()
                        )
                        notesStore.queueMasteryUpdate(
                            for: note,
                            profile: profile,
                            mastery: currentMastery,
                            lastReviewed: today,
                            nextReview: next
                        )
                    }
                    .font(.caption2.weight(.semibold))
                    .buttonStyle(.bordered)
                    .tint(PocketTheme.accent)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
    }

    private func appendQuickNoteCard(note: OfflineCachedNote, profile: ServerProfile) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Append Quick Study Note (Offline Queue)", systemImage: "square.and.pencil")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PocketTheme.text)

            TextEditor(text: $quickNoteDraft)
                .frame(minHeight: 72, maxHeight: 140)
                .padding(8)
                .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(PocketTheme.border, lineWidth: 1)
                )
                .accessibilityIdentifier("offlineReader.quickNoteEditor")

            HStack {
                if let quickNoteStatus {
                    Text(quickNoteStatus)
                        .font(.caption)
                        .foregroundStyle(PocketTheme.ok)
                }
                Spacer()
                Button {
                    appendOfflineQuickNote(for: note, profile: profile)
                } label: {
                    Label("Queue to Daily Note", systemImage: "tray.and.arrow.up")
                        .font(.subheadline.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
                .disabled(quickNoteDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("offlineReader.queueNoteButton")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
    }

    private var emptyDetailState: some View {
        VStack(spacing: 12) {
            Image(systemName: "book.pages")
                .font(.system(size: 38))
                .foregroundStyle(PocketTheme.textDim)
            Text("Select a cached note to read offline")
                .font(.headline)
                .foregroundStyle(PocketTheme.text)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(PocketTheme.elevated)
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
        guard !trimmed.isEmpty else { return }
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
        let result = sharedCoordinator.queueStore.enqueue(draft)
        sharedCoordinator.refreshPendingCounts()
        switch result {
        case .enqueued, .deduplicated:
            HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
            quickNoteDraft = ""
            quickNoteStatus = "Queued — will sync on reconnect."
        case .rejected(let reason):
            quickNoteStatus = reason.localizedDescription
        }
    }

    private static func suggestedReviewIntervalDays(for mastery: Int) -> Int {
        switch mastery {
        case 0, 1: return 1
        case 2: return 3
        case 3: return 7
        default: return 14
        }
    }

    private static func isoDateString(for date: Date) -> String {
        let formatter = DateFormatter()
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .current
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter.string(from: date)
    }
}
#endif
