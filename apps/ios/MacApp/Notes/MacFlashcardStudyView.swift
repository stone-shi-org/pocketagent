#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Knowledge Studio Flashcard Study View (`PA-423`, mirrors iOS `PA-396`
/// `NativeFlashcardStudyView`).
///
/// Reuses `NativeStudyDeckStore` and `OfflineStudySyncQueue` from `PocketAgentCoreMac`:
/// - Smooth 3D Y-axis flip animation (honoring Reduce Motion)
/// - macOS keyboard shortcuts: `Space` flips card, `1`–`4` rate (`Again` / `Hard` / `Good` / `Easy`)
/// - Strictly requires a loaded `baseVersion` (`card.canRate`) before enabling ratings
/// - Prunes stale queued disk entries after online mastery success
/// - Explicit HTTP `409 version_conflict` confirmation (**Apply My Rating** vs **Keep Server Version**)
/// - Launchable from Notes (`MacNotesBrowserView` / `MacNoteReaderView`), Attention Inbox
///   (*Due Reviews*), Offline Reader (`MacOfflineReaderView`), and menu commands
/// - Gated by `AppLockPolicy` and wiped immediately on lock, logout, server switch, or delete
public struct MacFlashcardStudyView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var appState: MacAppState
    @ObservedObject var deckStore: NativeStudyDeckStore

    public let profile: ServerProfile?
    public let request: MacFlashcardStudyRequest
    public let onOpenNoteInReader: ((String, String, String?, String) -> Void)?
    public let onOpenInWebView: ((String) -> Void)?
    public let onDismiss: () -> Void

    @State private var flipDegrees: Double = 0
    @State private var displayedCardIndex: Int = 0
    @State private var showingUnsyncedCloseAlert: Bool = false
    @State private var pendingPostDismissAction: (() -> Void)? = nil

    public init(
        appState: MacAppState,
        deckStore: NativeStudyDeckStore,
        profile: ServerProfile?,
        request: MacFlashcardStudyRequest,
        onOpenNoteInReader: ((String, String, String?, String) -> Void)? = nil,
        onOpenInWebView: ((String) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.deckStore = deckStore
        self.profile = profile
        self.request = request
        self.onOpenNoteInReader = onOpenNoteInReader
        self.onOpenInWebView = onOpenInWebView
        self.onDismiss = onDismiss
    }

    private var isOnline: Bool {
        appState.networkObserver.isOnline
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked {
                lockedPlaceholder
            } else {
                progressHeader

                if let conflict = deckStore.pendingConflict {
                    conflictResolutionBanner(conflict)
                } else if let err = deckStore.errorMessage {
                    statusBannerStrip(
                        message: err,
                        tint: .red,
                        icon: "exclamationmark.circle.fill",
                        showRetrySync: deckStore.hasPendingRetryableUpdates
                    )
                } else if let banner = deckStore.statusBanner {
                    statusBannerStrip(
                        message: banner,
                        tint: (deckStore.isOfflineMode || deckStore.hasUnsyncedMemoryUpdates) ? .orange : .accentColor,
                        icon: deckStore.hasUnsyncedMemoryUpdates
                            ? "exclamationmark.icloud"
                            : (deckStore.isOfflineMode ? "wifi.slash" : "checkmark.circle.fill"),
                        showRetrySync: deckStore.hasPendingRetryableUpdates
                    )
                } else if deckStore.hasUnsyncedMemoryUpdates {
                    statusBannerStrip(
                        message: "\(deckStore.unsyncedMemoryCount) unsynced rating\(deckStore.unsyncedMemoryCount == 1 ? "" : "s") held in memory only (not saved to disk).",
                        tint: .orange,
                        icon: "exclamationmark.icloud",
                        showRetrySync: true
                    )
                }

                if deckStore.isLoading {
                    loadingState
                } else if deckStore.cards.isEmpty {
                    emptyDeckState
                } else if deckStore.isDeckComplete {
                    sessionCompleteState
                } else if let card = deckStore.currentCard {
                    activeCardStage(card: card)
                    ratingControlsDock(for: card)
                }
            }
        }
        .frame(minWidth: 680, idealWidth: 780, minHeight: 540, idealHeight: 640)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macFlashcards.sheet")
        .task(id: "\(profile?.id.uuidString ?? "none"):\(request.id)") {
            guard !appState.isLocked,
                  AppLockPolicy.allowsFlashcardStudyPresentation(isLocked: appState.isLocked) else {
                deckStore.setLocked(appState.isLocked)
                onDismiss()
                return
            }
            await deckStore.loadDeck(
                profile: profile,
                vaultID: request.vaultID,
                vaultName: request.vaultName,
                hostID: request.hostID,
                focusPath: request.focusPath,
                isOnline: isOnline
            )
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                displayedCardIndex = deckStore.currentIndex
                flipDegrees = 0
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: MacNetworkPathObserver.networkDidChangeNotification)) { _ in
            guard !appState.isLocked else { return }
            Task { @MainActor in
                await deckStore.handleNetworkAvailabilityChanged(isOnline: appState.networkObserver.isOnline, profile: profile)
                appState.offlineNotesStore.refresh(for: profile)
            }
        }
        .onChange(of: deckStore.currentIndex) { _, newIndex in
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                displayedCardIndex = newIndex
                flipDegrees = 0
            }
        }
        .onChange(of: deckStore.isCardFlipped) { _, flipped in
            guard displayedCardIndex == deckStore.currentIndex else { return }
            if reduceMotion {
                flipDegrees = flipped ? 180 : 0
            } else {
                withAnimation(.spring(response: 0.38, dampingFraction: 0.80)) {
                    flipDegrees = flipped ? 180 : 0
                }
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                showingUnsyncedCloseAlert = false
                pendingPostDismissAction = nil
                deckStore.setLocked(true)
                onDismiss()
            }
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            showingUnsyncedCloseAlert = false
            pendingPostDismissAction = nil
            if appState.isLocked {
                onDismiss()
            }
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            showingUnsyncedCloseAlert = false
            pendingPostDismissAction = nil
            onDismiss()
        }
        .alert("Unsynced Ratings Will Be Lost", isPresented: $showingUnsyncedCloseAlert) {
            Button("Retry Sync") {
                Task { @MainActor in
                    let report = await deckStore.flushPendingUpdates(profile: profile)
                    appState.offlineNotesStore.refresh(for: profile)
                    if report.remainingMemoryUnsynced == 0 && deckStore.pendingConflict == nil && !appState.isLocked {
                        let followUp = pendingPostDismissAction
                        pendingPostDismissAction = nil
                        followUp?()
                        onDismiss()
                    }
                }
            }
            .disabled(deckStore.isFlushingPendingUpdates)

            Button("Discard & Close", role: .destructive) {
                let followUp = pendingPostDismissAction
                pendingPostDismissAction = nil
                followUp?()
                onDismiss()
            }

            Button("Cancel", role: .cancel) {
                pendingPostDismissAction = nil
            }
        } message: {
            let count = deckStore.unsyncedMemoryCount
            let noun = count == 1 ? "rating exists" : "ratings exist"
            Text("Offline caching is disabled, so \(count) unsynced \(noun) only in memory and will be lost if you close now. Retry Sync while online, or enable \"Cache Recent Notes Offline\" in Settings.")
        }
    }

    // MARK: - Header Bar

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "rectangle.stack.fill")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            VStack(alignment: .leading, spacing: 1) {
                Text("Flashcard Study")
                    .font(.headline)
                Text(deckStore.vaultName.isEmpty ? request.vaultName : deckStore.vaultName)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if let profile, let hostID = deckStore.hostID ?? request.hostID,
               let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: hostID) {
                MacHostColorBadgePill(badge: badge, compact: true)
            }

            Spacer()

            if deckStore.hasUnsyncedMemoryUpdates {
                Label("\(deckStore.unsyncedMemoryCount) unsynced (RAM)", systemImage: "exclamationmark.icloud")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.orange)
            } else if deckStore.isOfflineMode {
                Label("Offline", systemImage: "wifi.slash")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.orange)
            } else if deckStore.syncedOnlineCount > 0 {
                Label("\(deckStore.syncedOnlineCount) synced", systemImage: "checkmark.icloud")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.green)
            }

            if deckStore.currentCard != nil && !deckStore.isDeckComplete {
                Button {
                    triggerFlipViaShortcut()
                } label: {
                    Label(deckStore.isCardFlipped ? "Front" : "Flip", systemImage: "arrow.triangle.2.circlepath")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .keyboardShortcut(.space, modifiers: [])
                .disabled(appState.isLocked || deckStore.isSubmittingRating || deckStore.pendingConflict != nil)
                .help("Flip card (Space)")
                .accessibilityIdentifier("macFlashcards.headerFlipButton")
            }

            Button("Done") {
                requestDismiss()
            }
            .keyboardShortcut(.escape, modifiers: [])
            .accessibilityIdentifier("macFlashcards.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    // MARK: - Progress Bar

    private var progressHeader: some View {
        VStack(spacing: 6) {
            HStack {
                if !deckStore.cards.isEmpty {
                    let currentDisplay = min(deckStore.currentIndex + 1, deckStore.cards.count)
                    Text(
                        deckStore.isDeckComplete
                            ? "Completed \(deckStore.reviewedCount) review\(deckStore.reviewedCount == 1 ? "" : "s")"
                            : "Card \(currentDisplay) of \(deckStore.cards.count)"
                    )
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("macFlashcards.progressLabel")
                }
                Spacer()
                Text("Space Flip · 1 Again · 2 Hard · 3 Good · 4 Easy")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(Color(nsColor: .separatorColor))
                    Capsule()
                        .fill(Color.accentColor)
                        .frame(width: max(6, geo.size.width * deckStore.progressFraction))
                        .animation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.84), value: deckStore.progressFraction)
                }
            }
            .frame(height: 5)
            .accessibilityIdentifier("macFlashcards.progressBar")
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.6))
        .overlay(Divider(), alignment: .bottom)
    }

    // MARK: - 3D Flip Card Stage

    private func activeCardStage(card: StudyFlashcard) -> some View {
        ZStack {
            if let next = deckStore.nextCard {
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .fill(Color(nsColor: .textBackgroundColor).opacity(0.75))
                    .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
                    )
                    .overlay(
                        VStack(spacing: 4) {
                            Text(next.trackTitle)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Text(next.title)
                                .font(.headline)
                                .foregroundStyle(.secondary)
                                .multilineTextAlignment(.center)
                                .lineLimit(2)
                        }
                        .padding(24)
                    )
                    .scaleEffect(0.95)
                    .offset(y: 12)
                    .opacity(0.55)
                    .frame(maxWidth: 660, maxHeight: .infinity)
                    .allowsHitTesting(false)
            }

            ZStack {
                if flipDegrees < 90 {
                    cardFrontFace(card)
                } else {
                    cardBackFace(card)
                        .rotation3DEffect(.degrees(180), axis: (x: 0, y: 1, z: 0))
                }
            }
            .frame(maxWidth: 660, maxHeight: .infinity)
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
            )
            .shadow(color: Color.black.opacity(0.08), radius: 14, x: 0, y: 6)
            .rotation3DEffect(
                .degrees(flipDegrees),
                axis: (x: 0, y: 1, z: 0),
                perspective: 0.55
            )
            .contentShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            .onTapGesture {
                triggerFlipViaShortcut()
            }
            .accessibilityIdentifier("macFlashcards.activeCard")
            .id("\(card.id)-\(deckStore.currentIndex)")
        }
        .padding(.horizontal, 24)
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func cardFrontFace(_ card: StudyFlashcard) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Text(card.trackTitle)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(Color.accentColor.opacity(0.12), in: Capsule())

                Text("L\(card.mastery) \(OfflineCachedNote.masteryDisplayName(for: card.mastery))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(card.mastery >= 3 ? Color.green : Color.primary)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(Color.secondary.opacity(0.12), in: Capsule())

                Spacer()

                Text(card.dueBadgeLabel)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(card.overdueDays > 0 ? Color.orange : Color.secondary)
            }

            Spacer(minLength: 6)

            VStack(alignment: .leading, spacing: 12) {
                Text("RECALL PROMPT")
                    .font(.caption2.weight(.bold))
                    .tracking(1.0)
                    .foregroundStyle(.secondary)

                Text(card.title)
                    .font(.title.weight(.bold))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityIdentifier("macFlashcards.cardTitle")

                if !card.promptCues.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(card.promptCues, id: \.self) { cue in
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "questionmark.circle")
                                    .font(.caption)
                                    .foregroundStyle(Color.accentColor)
                                    .padding(.top, 2)
                                Text(cue)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }

            Spacer(minLength: 6)

            HStack {
                Label("Click card or press Space to reveal answer", systemImage: "keyboard")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Spacer()
                if card.isLoadingContent {
                    HStack(spacing: 5) {
                        ProgressView().controlSize(.mini)
                        Text("Loading note version…")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .padding(24)
    }

    private func cardBackFace(_ card: StudyFlashcard) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Label("ANSWER & KEY TAKEAWAYS", systemImage: "book.pages.fill")
                    .font(.caption2.weight(.bold))
                    .tracking(0.8)
                    .foregroundStyle(Color.accentColor)
                Spacer()
                if let onOpenNoteInReader {
                    Button {
                        requestDismiss {
                            onOpenNoteInReader(card.vaultID, card.vaultName, card.hostID, card.path)
                        }
                    } label: {
                        Label("Read Note", systemImage: "doc.text")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .accessibilityIdentifier("macFlashcards.openNoteButton")
                }
                if let onOpenInWebView {
                    Button {
                        requestDismiss {
                            onOpenInWebView(card.fullWebHashRoute)
                        }
                    } label: {
                        Label("Full Editor", systemImage: "safari")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .accessibilityIdentifier("macFlashcards.openWebButton")
                }
            }

            Text(card.title)
                .font(.headline.weight(.bold))

            Divider()

            ScrollView {
                if let answer = card.answerMarkdown, !answer.isEmpty {
                    MacNoteMarkdownView(
                        markdown: answer,
                        isInteractiveCheckboxesEnabled: false,
                        isLocked: appState.isLocked
                    )
                } else if card.isLoadingContent || !card.isContentLoaded {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Loading lesson notes…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 12)
                } else {
                    Text("No markdown body available for this lesson yet. Open the full note to add study notes.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(22)
    }

    // MARK: - Rating Dock (Space Flip, 1–4 Rate, baseVersion Guard)

    private func ratingControlsDock(for card: StudyFlashcard) -> some View {
        VStack(spacing: 8) {
            if !card.canRate {
                HStack(spacing: 8) {
                    if card.isLoadingContent {
                        ProgressView().controlSize(.mini)
                        Text("Loading note version required for safe mastery sync…")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                        Text(card.contentLoadError ?? "Note version is required before rating so server edits are never overwritten.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if !card.isLoadingContent {
                        Button("Retry") {
                            Task { @MainActor in
                                await deckStore.retryCurrentCardLoad(profile: profile)
                            }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(appState.isLocked || profile == nil)
                        .accessibilityIdentifier("macFlashcards.retryVersionButton")
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .frame(maxWidth: 660)
                .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 8))
            }

            if !deckStore.isCardFlipped {
                Button {
                    triggerFlipViaShortcut()
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.triangle.2.circlepath")
                        Text("Show Answer")
                            .fontWeight(.semibold)
                        Text("Space")
                            .font(.caption2.monospaced().weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.white.opacity(0.22), in: RoundedRectangle(cornerRadius: 4))
                    }
                    .foregroundStyle(.white)
                    .frame(maxWidth: 420)
                    .padding(.vertical, 10)
                    .background(Color.accentColor, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(appState.isLocked || deckStore.isSubmittingRating || deckStore.pendingConflict != nil)
                .accessibilityIdentifier("macFlashcards.flipButton")
            } else {
                let ratings: [(StudyCardRating, KeyEquivalent, String)] = [
                    (.again, "1", "1"),
                    (.hard, "2", "2"),
                    (.good, "3", "3"),
                    (.easy, "4", "4"),
                ]
                let ratingDisabled = !card.canRate
                    || deckStore.isSubmittingRating
                    || deckStore.pendingConflict != nil
                    || appState.isLocked

                HStack(spacing: 10) {
                    ForEach(ratings, id: \.0) { rating, keyEq, keyDigit in
                        let interval = StudyCardScheduler.previewIntervalLabel(
                            currentMastery: card.mastery,
                            rating: rating
                        )
                        let tint = ratingColor(for: rating)
                        Button {
                            triggerRatingViaShortcut(keyDigit: keyDigit)
                        } label: {
                            VStack(spacing: 2) {
                                HStack(spacing: 5) {
                                    Text(keyDigit)
                                        .font(.caption2.monospaced().weight(.bold))
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1)
                                        .background(Color.white.opacity(0.22), in: RoundedRectangle(cornerRadius: 4))
                                    Text(rating.title)
                                        .font(.subheadline.weight(.bold))
                                }
                                Text("+\(interval)")
                                    .font(.caption2.monospacedDigit().weight(.semibold))
                                    .opacity(0.85)
                            }
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .background(
                                (ratingDisabled ? Color.secondary.opacity(0.4) : tint),
                                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                            )
                        }
                        .buttonStyle(.plain)
                        .keyboardShortcut(keyEq, modifiers: [])
                        .disabled(ratingDisabled)
                        .help("\(rating.title) (+\(interval)) — press \(keyDigit)")
                        .accessibilityIdentifier("macFlashcards.rate.\(rating.rawValue)")
                    }
                }
                .frame(maxWidth: 660)
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity)
        .background(Color(nsColor: .controlBackgroundColor))
        .overlay(Divider(), alignment: .top)
    }

    // MARK: - 409 Conflict Banner & Status Strip

    private func conflictResolutionBanner(_ conflict: StudyDeckConflictState) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(.orange)
                Text("Version Conflict on \"\(conflict.card.title)\"")
                    .font(.subheadline.weight(.semibold))
                if let actor = conflict.actorLabel, !actor.isEmpty {
                    Text("(\(actor))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            Text(
                conflict.message.isEmpty
                    ? "This note changed on the server before your rating synced. Choose whether to apply your rating over the latest server version or keep the server's version."
                    : conflict.message
            )
            .font(.caption)
            .foregroundStyle(.secondary)

            HStack(spacing: 8) {
                Button("Apply My Rating (L\(conflict.schedule.mastery))") {
                    Task { @MainActor in
                        _ = await deckStore.resolveConflictApplyMine(profile: profile)
                        appState.offlineNotesStore.refresh(for: profile)
                    }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(deckStore.isSubmittingRating || appState.isLocked)
                .accessibilityIdentifier("macFlashcards.conflict.applyMineButton")

                Button("Keep Server Version", role: .destructive) {
                    Task { @MainActor in
                        await deckStore.resolveConflictKeepServer(profile: profile)
                        appState.offlineNotesStore.refresh(for: profile)
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(deckStore.isSubmittingRating || appState.isLocked)
                .accessibilityIdentifier("macFlashcards.conflict.keepServerButton")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.12))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("macFlashcards.conflictBanner")
    }

    private func statusBannerStrip(
        message: String,
        tint: Color,
        icon: String,
        showRetrySync: Bool
    ) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.caption)
                .foregroundStyle(tint)
            Text(message)
                .font(.caption)
                .lineLimit(2)
            Spacer(minLength: 4)
            if showRetrySync && !appState.isLocked {
                Button {
                    Task { @MainActor in
                        _ = await deckStore.flushPendingUpdates(profile: profile)
                        appState.offlineNotesStore.refresh(for: profile)
                    }
                } label: {
                    if deckStore.isFlushingPendingUpdates {
                        ProgressView().controlSize(.mini)
                    } else {
                        Text("Retry Sync")
                            .font(.caption2.weight(.semibold))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(deckStore.isFlushingPendingUpdates)
                .accessibilityIdentifier("macFlashcards.retrySyncButton")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .background(tint.opacity(0.10))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("macFlashcards.statusBanner")
    }

    // MARK: - Actions (Routed via MacFlashcardKeyboardRouter)

    private func triggerFlipViaShortcut() {
        let action = MacFlashcardKeyboardRouter.resolve(
            characters: " ",
            hasPrimaryModifier: false,
            isLocked: appState.isLocked,
            hasActiveCard: deckStore.currentCard != nil,
            isCardFlipped: deckStore.isCardFlipped,
            canRateCurrentCard: deckStore.currentCard?.canRate == true,
            isSubmitting: deckStore.isSubmittingRating,
            hasPendingConflict: deckStore.pendingConflict != nil
        )
        if action == .flip {
            deckStore.flipCurrentCard()
        }
    }

    private func triggerRatingViaShortcut(keyDigit: String) {
        let action = MacFlashcardKeyboardRouter.resolve(
            characters: keyDigit,
            hasPrimaryModifier: false,
            isLocked: appState.isLocked,
            hasActiveCard: deckStore.currentCard != nil,
            isCardFlipped: deckStore.isCardFlipped,
            canRateCurrentCard: deckStore.currentCard?.canRate == true,
            isSubmitting: deckStore.isSubmittingRating,
            hasPendingConflict: deckStore.pendingConflict != nil
        )
        if case .rate(let rating) = action {
            submitRating(rating)
        }
    }

    private func submitRating(_ rating: StudyCardRating) {
        guard !appState.isLocked else { return }
        Task { @MainActor in
            _ = await deckStore.rateCurrentCard(rating, profile: profile, isOnline: isOnline)
            appState.offlineNotesStore.refresh(for: profile)
        }
    }

    private func requestDismiss(then followUp: (() -> Void)? = nil) {
        if deckStore.hasUnsyncedMemoryUpdates && !appState.isLocked {
            pendingPostDismissAction = followUp
            showingUnsyncedCloseAlert = true
            return
        }
        followUp?()
        onDismiss()
    }

    private func ratingColor(for rating: StudyCardRating) -> Color {
        switch rating {
        case .again: return .red
        case .hard: return .orange
        case .good: return .green
        case .easy: return .accentColor
        }
    }

    // MARK: - Loading / Empty / Complete / Locked States

    private var loadingState: some View {
        VStack(spacing: 10) {
            ProgressView()
            Text("Loading Knowledge Studio deck…")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var emptyDeckState: some View {
        VStack(spacing: 12) {
            Image(systemName: "graduationcap")
                .font(.system(size: 38))
                .foregroundStyle(Color.accentColor)
            Text("No flashcards ready yet")
                .font(.title3.weight(.bold))
            Text("Add Knowledge Studio lessons with mastery metadata in this vault (or enable \"Cache Recent Notes Offline\" in Settings to study cached lessons offline).")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
            Button("Done") {
                requestDismiss()
            }
            .buttonStyle(.borderedProminent)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("macFlashcards.emptyState")
    }

    private var sessionCompleteState: some View {
        VStack(spacing: 16) {
            Image(systemName: "checkmark.seal.fill")
                .font(.system(size: 46))
                .foregroundStyle(.green)

            VStack(spacing: 4) {
                Text("Study Session Complete")
                    .font(.title2.weight(.bold))
                Text("Reviewed \(deckStore.reviewedCount) card\(deckStore.reviewedCount == 1 ? "" : "s") · \(deckStore.syncedOnlineCount) synced online")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 10) {
                ForEach(StudyCardRating.allCases) { rating in
                    let count = deckStore.ratingCounts[rating] ?? 0
                    VStack(spacing: 2) {
                        Text("\(count)")
                            .font(.headline.monospacedDigit())
                            .foregroundStyle(ratingColor(for: rating))
                        Text(rating.title)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    .frame(width: 76)
                    .padding(.vertical, 8)
                    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
                }
            }

            HStack(spacing: 10) {
                Button("Study Again") {
                    deckStore.restartSession()
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("macFlashcards.restartButton")

                Button("Done") {
                    requestDismiss()
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("macFlashcards.completeState")
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.title)
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to study flashcards.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
#endif
