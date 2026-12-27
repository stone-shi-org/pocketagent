#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// 120 Hz Anki-style swipeable Knowledge Studio Flashcard & Study Deck (`PA-396`).
///
/// Launchable from `NativeNotesBrowserView`, `AttentionInboxView` (*Due Reviews*),
/// or `OfflineReaderView`. Features a smooth 3D Y-axis card flip, 120 Hz drag/swipe
/// gesture with spring physics, subtle haptics, live progress bar, explicit
/// **Again / Hard / Good / Easy** rating buttons, immediate `PATCH .../learning/mastery`
/// sync when online, seamless `OfflineStudySyncQueue` handoff when offline, and
/// explicit user confirmation on HTTP `409 version_conflict`.
public struct NativeFlashcardStudyView: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dismiss) private var dismiss
    @ObservedObject public var deckStore: NativeStudyDeckStore
    @ObservedObject public var appLock: AppLockManager
    @ObservedObject private var networkObserver = NetworkPathObserver.shared

    public let profile: ServerProfile?
    public let vaultID: String?
    public let vaultName: String
    public let hostID: String?
    public let focusPath: String?
    public let onOpenNoteInReader: ((String, String, String?, String) -> Void)?
    public let onOpenInWebView: ((String) -> Void)?
    public let onDismiss: () -> Void

    @State private var dragOffset: CGSize = .zero
    @State private var crossedSwipeThreshold: Bool = false
    @State private var flipDegrees: Double = 0
    @State private var displayedCardIndex: Int = 0
    @State private var showingUnsyncedCloseAlert: Bool = false
    @State private var pendingPostDismissAction: (() -> Void)? = nil

    private let swipeCommitThreshold: CGFloat = 110

    public init(
        deckStore: NativeStudyDeckStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        vaultID: String?,
        vaultName: String = "Knowledge Studio",
        hostID: String? = nil,
        focusPath: String? = nil,
        onOpenNoteInReader: ((String, String, String?, String) -> Void)? = nil,
        onOpenInWebView: ((String) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.deckStore = deckStore
        self.appLock = appLock
        self.profile = profile
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.focusPath = focusPath
        self.onOpenNoteInReader = onOpenNoteInReader
        self.onOpenInWebView = onOpenInWebView
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if appLock.isLocked {
                    lockedPlaceholder
                } else {
                    progressHeader

                    if let conflict = deckStore.pendingConflict {
                        conflictResolutionBanner(conflict)
                    } else if let err = deckStore.errorMessage {
                        statusPillBanner(
                            message: err,
                            tint: PocketTheme.danger,
                            icon: "exclamationmark.circle.fill",
                            showRetrySync: deckStore.hasPendingRetryableUpdates
                        )
                    } else if let banner = deckStore.statusBanner {
                        statusPillBanner(
                            message: banner,
                            tint: (deckStore.isOfflineMode || deckStore.hasUnsyncedMemoryUpdates) ? PocketTheme.warn : PocketTheme.accent,
                            icon: deckStore.hasUnsyncedMemoryUpdates
                                ? "exclamationmark.icloud"
                                : (deckStore.isOfflineMode ? "wifi.slash" : "checkmark.circle.fill"),
                            showRetrySync: deckStore.hasPendingRetryableUpdates
                        )
                    } else if deckStore.hasUnsyncedMemoryUpdates {
                        statusPillBanner(
                            message: "\(deckStore.unsyncedMemoryCount) unsynced rating\(deckStore.unsyncedMemoryCount == 1 ? "" : "s") held in memory only (not saved to disk).",
                            tint: PocketTheme.warn,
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
            .background(PocketTheme.elevated.ignoresSafeArea())
            .navigationTitle("Flashcard Study")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if deckStore.hasUnsyncedMemoryUpdates {
                        Label("\(deckStore.unsyncedMemoryCount) unsynced", systemImage: "exclamationmark.icloud")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.warn)
                    } else if deckStore.isOfflineMode {
                        Label("Offline", systemImage: "wifi.slash")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.warn)
                    } else if deckStore.syncedOnlineCount > 0 {
                        Label("\(deckStore.syncedOnlineCount) synced", systemImage: "checkmark.icloud")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.ok)
                    }
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") {
                        requestDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("flashcards.doneButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .interactiveDismissDisabled(deckStore.hasUnsyncedMemoryUpdates && !appLock.isLocked)
        .accessibilityIdentifier("flashcards.view")
        .alert("Unsynced Ratings Will Be Lost", isPresented: $showingUnsyncedCloseAlert) {
            Button("Retry Sync") {
                Task { @MainActor in
                    let report = await deckStore.flushPendingUpdates(profile: profile)
                    if report.remainingMemoryUnsynced == 0 && deckStore.pendingConflict == nil && !appLock.isLocked {
                        let followUp = pendingPostDismissAction
                        pendingPostDismissAction = nil
                        // Let UIKit finish dismissing the alert before dismissing the parent sheet.
                        try? await Task.sleep(nanoseconds: 180_000_000)
                        guard !appLock.isLocked else { return }
                        followUp?()
                        onDismiss()
                        dismiss()
                    }
                }
            }
            .disabled(deckStore.isFlushingPendingUpdates)

            Button("Discard & Close", role: .destructive) {
                let followUp = pendingPostDismissAction
                pendingPostDismissAction = nil
                Task { @MainActor in
                    // Let UIKit finish dismissing the alert before dismissing the parent sheet.
                    try? await Task.sleep(nanoseconds: 180_000_000)
                    followUp?()
                    onDismiss()
                    dismiss()
                }
            }

            Button("Cancel", role: .cancel) {
                pendingPostDismissAction = nil
            }
        } message: {
            let count = deckStore.unsyncedMemoryCount
            let noun = count == 1 ? "rating exists" : "ratings exist"
            Text(
                "Offline caching is disabled, so \(count) unsynced \(noun) only in memory and will be lost if you close now. Retry Sync while online, or enable \"Cache Recent Notes Offline\" in Settings."
            )
        }
        .task(id: "\(profile?.id.uuidString ?? "none"):\(vaultID ?? "all"):\(focusPath ?? "")") {
            guard !appLock.isLocked else { return }
            await deckStore.loadDeck(
                profile: profile,
                vaultID: vaultID,
                vaultName: vaultName,
                hostID: hostID,
                focusPath: focusPath,
                isOnline: networkObserver.isOnline
            )
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                displayedCardIndex = deckStore.currentIndex
                flipDegrees = 0
                dragOffset = .zero
                crossedSwipeThreshold = false
            }
        }
        .onChange(of: networkObserver.isOnline) { _, isOnline in
            guard !appLock.isLocked else { return }
            Task {
                await deckStore.handleNetworkAvailabilityChanged(isOnline: isOnline, profile: profile)
            }
        }
        .onChange(of: deckStore.currentIndex) { _, newIndex in
            var tx = Transaction()
            tx.disablesAnimations = true
            withTransaction(tx) {
                displayedCardIndex = newIndex
                flipDegrees = 0
                dragOffset = .zero
                crossedSwipeThreshold = false
            }
        }
        .onChange(of: deckStore.isCardFlipped) { _, flipped in
            guard displayedCardIndex == deckStore.currentIndex else { return }
            if reduceMotion {
                flipDegrees = flipped ? 180 : 0
            } else {
                withAnimation(.spring(response: 0.42, dampingFraction: 0.78)) {
                    flipDegrees = flipped ? 180 : 0
                }
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                deckStore.setLocked(true)
                onDismiss()
            }
        }
    }

    // MARK: - Progress Bar Header

    private var progressHeader: some View {
        VStack(spacing: 6) {
            HStack {
                Text(deckStore.vaultName.isEmpty ? vaultName : deckStore.vaultName)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                    .lineLimit(1)
                Spacer()
                if !deckStore.cards.isEmpty {
                    let currentDisplay = min(deckStore.currentIndex + 1, deckStore.cards.count)
                    Text(
                        deckStore.isDeckComplete
                            ? "Completed \(deckStore.reviewedCount) review\(deckStore.reviewedCount == 1 ? "" : "s")"
                            : "Card \(currentDisplay) of \(deckStore.cards.count)"
                    )
                    .font(.caption.monospacedDigit().weight(.semibold))
                    .foregroundStyle(PocketTheme.textDim)
                    .accessibilityIdentifier("flashcards.progressLabel")
                }
            }

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(PocketTheme.border)
                    Capsule()
                        .fill(PocketTheme.accent)
                        .frame(width: max(6, geo.size.width * deckStore.progressFraction))
                        .animation(reduceMotion ? nil : .spring(response: 0.34, dampingFraction: 0.84), value: deckStore.progressFraction)
                }
            }
            .frame(height: 6)
            .accessibilityIdentifier("flashcards.progressBar")
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .bottom)
    }

    // MARK: - 120 Hz Swipeable 3D Flip Card Stage

    private func activeCardStage(card: StudyFlashcard) -> some View {
        let swipeProgress = min(1.0, abs(dragOffset.width) / swipeCommitThreshold)
        let isSwipingRight = dragOffset.width > 12
        let isSwipingLeft = dragOffset.width < -12

        return ZStack {
            // Next card depth preview underneath
            if let next = deckStore.nextCard {
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .fill(PocketTheme.background.opacity(0.82))
                    .overlay(
                        RoundedRectangle(cornerRadius: 22, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )
                    .overlay(
                        VStack(spacing: 6) {
                            Text(next.trackTitle)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.textDim)
                            Text(next.title)
                                .font(.headline)
                                .foregroundStyle(PocketTheme.textDim)
                                .multilineTextAlignment(.center)
                                .lineLimit(2)
                        }
                        .padding(24)
                    )
                    .scaleEffect(0.94 + 0.04 * swipeProgress)
                    .offset(y: 14 - 8 * swipeProgress)
                    .opacity(0.65)
                    .frame(maxWidth: 620, maxHeight: .infinity)
                    .allowsHitTesting(false)
            }

            // Active top card with 3D Y-axis flip and 120 Hz spring drag gesture
            ZStack {
                if flipDegrees < 90 {
                    cardFrontFace(card)
                } else {
                    cardBackFace(card)
                        .rotation3DEffect(.degrees(180), axis: (x: 0, y: 1, z: 0))
                }
            }
            .frame(maxWidth: 620, maxHeight: .infinity)
            .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .stroke(
                        isSwipingRight
                            ? PocketTheme.ok.opacity(0.35 + 0.65 * swipeProgress)
                            : (isSwipingLeft
                                ? PocketTheme.danger.opacity(0.35 + 0.65 * swipeProgress)
                                : PocketTheme.borderStrong.opacity(0.7)),
                        lineWidth: (isSwipingRight || isSwipingLeft) ? 2.5 : 1
                    )
            )
            .overlay(alignment: .topLeading) {
                if isSwipingRight && swipeProgress > 0.25 {
                    Label("GOOD", systemImage: "checkmark.circle.fill")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PocketTheme.ok, in: Capsule())
                        .padding(18)
                        .opacity(Double(swipeProgress))
                }
            }
            .overlay(alignment: .topTrailing) {
                if isSwipingLeft && swipeProgress > 0.25 {
                    Label("AGAIN", systemImage: "arrow.counterclockwise")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PocketTheme.danger, in: Capsule())
                        .padding(18)
                        .opacity(Double(swipeProgress))
                }
            }
            .shadow(color: Color.black.opacity(0.08), radius: 16, x: 0, y: 8)
            .rotation3DEffect(
                .degrees(flipDegrees),
                axis: (x: 0, y: 1, z: 0),
                perspective: 0.55
            )
            .offset(x: dragOffset.width, y: dragOffset.height * 0.16)
            .rotationEffect(.degrees(Double(dragOffset.width / 22.0)))
            .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
            .onTapGesture {
                triggerFlip()
            }
            .gesture(
                DragGesture(minimumDistance: 16)
                    .onChanged { value in
                        guard !deckStore.isSubmittingRating, deckStore.pendingConflict == nil else { return }
                        dragOffset = value.translation
                        let over = abs(value.translation.width) >= swipeCommitThreshold
                        if over && !crossedSwipeThreshold {
                            crossedSwipeThreshold = true
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                        } else if !over && crossedSwipeThreshold {
                            crossedSwipeThreshold = false
                        }
                    }
                    .onEnded { value in
                        guard !deckStore.isSubmittingRating, deckStore.pendingConflict == nil else {
                            resetDrag()
                            return
                        }
                        if value.translation.width >= swipeCommitThreshold {
                            commitSwipeRating(.good, direction: 1)
                        } else if value.translation.width <= -swipeCommitThreshold {
                            commitSwipeRating(.again, direction: -1)
                        } else {
                            resetDrag()
                        }
                    }
            )
            .accessibilityIdentifier("flashcards.activeCard")
            .id("\(card.id)-\(deckStore.currentIndex)")
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func cardFrontFace(_ card: StudyFlashcard) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 8) {
                Text(card.trackTitle)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(PocketTheme.accent.opacity(0.10), in: Capsule())

                Text("L\(card.mastery) \(OfflineCachedNote.masteryDisplayName(for: card.mastery))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(card.mastery >= 3 ? PocketTheme.ok : PocketTheme.text)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(PocketTheme.elevated, in: Capsule())

                Spacer()

                Text(card.dueBadgeLabel)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(card.overdueDays > 0 ? PocketTheme.warn : PocketTheme.textDim)
            }

            Spacer(minLength: 8)

            VStack(alignment: .leading, spacing: 12) {
                Text("RECALL PROMPT")
                    .font(.caption2.weight(.bold))
                    .tracking(1.1)
                    .foregroundStyle(PocketTheme.textDim)

                Text(card.title)
                    .font(.title.weight(.bold))
                    .foregroundStyle(PocketTheme.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("flashcards.cardTitle")

                if !card.promptCues.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(card.promptCues, id: \.self) { cue in
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "questionmark.circle")
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.accent)
                                    .padding(.top, 2)
                                Text(cue)
                                    .font(.subheadline)
                                    .foregroundStyle(PocketTheme.textDim)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }

            Spacer(minLength: 8)

            HStack {
                Label("Tap card to flip · Swipe right = Good, left = Again", systemImage: "hand.tap")
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                Spacer()
            }
        }
        .padding(22)
    }

    private func cardBackFace(_ card: StudyFlashcard) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("ANSWER & KEY TAKEAWAYS", systemImage: "book.pages.fill")
                    .font(.caption2.weight(.bold))
                    .tracking(0.8)
                    .foregroundStyle(PocketTheme.accent)
                Spacer()
                if let onOpenNoteInReader {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        requestDismiss {
                            onOpenNoteInReader(card.vaultID, card.vaultName, card.hostID, card.path)
                        }
                    } label: {
                        Label("Read Note", systemImage: "doc.text")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .accessibilityIdentifier("flashcards.openNoteButton")
                }
                if let onOpenInWebView {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        requestDismiss {
                            onOpenInWebView(card.fullWebHashRoute)
                        }
                    } label: {
                        Label("Full Editor", systemImage: "pencil.and.scribble")
                            .font(.caption2.weight(.semibold))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                    .accessibilityIdentifier("flashcards.openWebButton")
                }
            }

            Text(card.title)
                .font(.headline.weight(.bold))
                .foregroundStyle(PocketTheme.text)

            Divider()

            ScrollView {
                if let answer = card.answerMarkdown, !answer.isEmpty {
                    NativeNoteMarkdownView(
                        markdown: answer,
                        isInteractiveCheckboxesEnabled: false,
                        isLocked: appLock.isLocked
                    )
                } else if !card.isContentLoaded {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Loading lesson notes…")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .padding(.vertical, 12)
                } else {
                    Text("No markdown body available for this lesson yet. Open the full note to add study notes.")
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.textDim)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(20)
    }

    // MARK: - Explicit Again / Hard / Good / Easy Rating Dock

    private func ratingControlsDock(for card: StudyFlashcard) -> some View {
        VStack(spacing: 10) {
            if !deckStore.isCardFlipped {
                Button {
                    triggerFlip()
                } label: {
                    Label("Show Answer", systemImage: "arrow.triangle.2.circlepath")
                        .font(.headline.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: 560)
                        .padding(.vertical, 14)
                        .background(PocketTheme.accent, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .accessibilityIdentifier("flashcards.flipButton")
            } else {
                HStack(spacing: 8) {
                    ForEach(StudyCardRating.allCases) { rating in
                        let interval = StudyCardScheduler.previewIntervalLabel(
                            currentMastery: card.mastery,
                            rating: rating
                        )
                        let tint = ratingColor(for: rating)
                        Button {
                            submitRating(rating)
                        } label: {
                            VStack(spacing: 3) {
                                Text(rating.title)
                                    .font(.subheadline.weight(.bold))
                                Text("+\(interval)")
                                    .font(.caption2.monospacedDigit().weight(.semibold))
                                    .opacity(0.85)
                            }
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 11)
                            .background(tint, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .pocketPointerEffect(.lift, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .disabled(deckStore.isSubmittingRating || deckStore.pendingConflict != nil || appLock.isLocked)
                        .accessibilityIdentifier("flashcards.rate.\(rating.rawValue)")
                    }
                }
                .frame(maxWidth: 620)
            }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity)
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .top)
    }

    // MARK: - 409 Conflict Confirmation Banner

    private func conflictResolutionBanner(_ conflict: StudyDeckConflictState) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(PocketTheme.warn)
                Text("Version Conflict on \"\(conflict.card.title)\"")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
            }
            Text(
                conflict.message.isEmpty
                    ? "This note changed on the server before your rating synced."
                    : conflict.message
            )
            .font(.caption)
            .foregroundStyle(PocketTheme.textDim)
            HStack(spacing: 8) {
                Button("Apply My Rating (L\(conflict.schedule.mastery))") {
                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                    Task {
                        _ = await deckStore.resolveConflictApplyMine(profile: profile)
                    }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
                .accessibilityIdentifier("flashcards.conflict.applyMineButton")

                Button("Keep Server Version", role: .destructive) {
                    Task {
                        await deckStore.resolveConflictKeepServer(profile: profile)
                    }
                }
                .font(.caption.weight(.medium))
                .buttonStyle(.bordered)
                .accessibilityIdentifier("flashcards.conflict.keepServerButton")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.warn.opacity(0.12))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("flashcards.conflictBanner")
    }

    private func statusPillBanner(
        message: String,
        tint: Color,
        icon: String,
        showRetrySync: Bool = false
    ) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.caption)
                .foregroundStyle(tint)
            Text(message)
                .font(.caption)
                .foregroundStyle(PocketTheme.text)
                .lineLimit(3)
            Spacer(minLength: 4)
            if showRetrySync && !appLock.isLocked {
                Button {
                    Task {
                        _ = await deckStore.flushPendingUpdates(profile: profile)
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
                .tint(tint)
                .disabled(deckStore.isFlushingPendingUpdates)
                .accessibilityIdentifier("flashcards.retrySyncButton")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(tint.opacity(0.10))
        .accessibilityIdentifier("flashcards.statusBanner")
    }

    private func requestDismiss(then followUp: (() -> Void)? = nil) {
        if deckStore.hasUnsyncedMemoryUpdates && !appLock.isLocked {
            pendingPostDismissAction = followUp
            showingUnsyncedCloseAlert = true
            return
        }
        followUp?()
        onDismiss()
    }

    // MARK: - Actions & Animations

    private func triggerFlip() {
        guard !appLock.isLocked, !deckStore.isSubmittingRating else { return }
        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        deckStore.flipCurrentCard()
    }

    private func resetDrag() {
        crossedSwipeThreshold = false
        if reduceMotion {
            dragOffset = .zero
        } else {
            withAnimation(.spring(response: 0.30, dampingFraction: 0.78)) {
                dragOffset = .zero
            }
        }
    }

    private func commitSwipeRating(_ rating: StudyCardRating, direction: CGFloat) {
        if reduceMotion {
            dragOffset = .zero
            submitRating(rating)
        } else {
            withAnimation(.easeOut(duration: 0.18)) {
                dragOffset = CGSize(width: direction * 460, height: 18)
            }
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 160_000_000)
                dragOffset = .zero
                submitRating(rating)
            }
        }
    }

    private func submitRating(_ rating: StudyCardRating) {
        guard !appLock.isLocked else { return }
        switch rating {
        case .again: HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
        case .hard: HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
        case .good, .easy: HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
        }
        Task {
            _ = await deckStore.rateCurrentCard(rating, profile: profile, isOnline: networkObserver.isOnline)
        }
    }

    private func ratingColor(for rating: StudyCardRating) -> Color {
        switch rating {
        case .again: return PocketTheme.danger
        case .hard: return PocketTheme.warn
        case .good: return PocketTheme.ok
        case .easy: return PocketTheme.accent
        }
    }

    // MARK: - Empty / Loading / Completion States

    private var loadingState: some View {
        VStack(spacing: 12) {
            ProgressView()
            Text("Loading Knowledge Studio deck…")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var emptyDeckState: some View {
        VStack(spacing: 14) {
            Image(systemName: "graduationcap")
                .font(.system(size: 40))
                .foregroundStyle(PocketTheme.accent)
            Text("No flashcards ready yet")
                .font(.title3.weight(.bold))
                .foregroundStyle(PocketTheme.text)
            Text("Enable Knowledge Studio lessons with mastery metadata in this vault (or cache lessons offline) to start spaced-repetition reviews.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 340)
            Button("Done", action: onDismiss)
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("flashcards.emptyState")
    }

    private var sessionCompleteState: some View {
        VStack(spacing: 18) {
            Image(systemName: "checkmark.seal.fill")
                .font(.system(size: 48))
                .foregroundStyle(PocketTheme.ok)

            VStack(spacing: 6) {
                Text("Study Session Complete")
                    .font(.title2.weight(.bold))
                    .foregroundStyle(PocketTheme.text)
                Text(sessionCompletionSummaryText)
                    .font(.subheadline)
                    .foregroundStyle(deckStore.hasUnsyncedMemoryUpdates ? PocketTheme.warn : PocketTheme.textDim)
                    .multilineTextAlignment(.center)
            }

            if deckStore.hasPendingRetryableUpdates && !appLock.isLocked {
                Button {
                    Task {
                        _ = await deckStore.flushPendingUpdates(profile: profile)
                    }
                } label: {
                    if deckStore.isFlushingPendingUpdates {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.small)
                            Text("Syncing…")
                        }
                    } else {
                        Label("Retry Sync Now", systemImage: "arrow.triangle.2.circlepath")
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.warn)
                .disabled(deckStore.isFlushingPendingUpdates)
                .accessibilityIdentifier("flashcards.complete.retrySyncButton")
            }

            HStack(spacing: 10) {
                ForEach(StudyCardRating.allCases) { rating in
                    let count = deckStore.ratingCounts[rating, default: 0]
                    VStack(spacing: 3) {
                        Text("\(count)")
                            .font(.headline.monospacedDigit())
                            .foregroundStyle(ratingColor(for: rating))
                        Text(rating.title)
                            .font(.caption2)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .frame(minWidth: 64)
                    .padding(.vertical, 10)
                    .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )
                }
            }

            HStack(spacing: 12) {
                Button("Study Again") {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    deckStore.restartSession()
                }
                .buttonStyle(.bordered)
                .tint(PocketTheme.accent)
                .accessibilityIdentifier("flashcards.studyAgainButton")

                Button("Done") {
                    requestDismiss()
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("flashcards.completeState")
    }

    private var sessionCompletionSummaryText: String {
        let base = "Reviewed \(deckStore.reviewedCount) card\(deckStore.reviewedCount == 1 ? "" : "s") · \(deckStore.syncedOnlineCount) synced online"
        if deckStore.hasUnsyncedMemoryUpdates {
            let n = deckStore.unsyncedMemoryCount
            return "\(base) · \(n) unsynced in memory (not saved to disk)"
        }
        if deckStore.queuedOfflineCount > 0 {
            return "\(base), \(deckStore.queuedOfflineCount) queued on disk"
        }
        return base
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to study flashcards.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
#endif
