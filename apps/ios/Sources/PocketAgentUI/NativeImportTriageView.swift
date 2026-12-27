#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Native 120 Hz Knowledge Studio Import Triage Queue (`PA-402`).
///
/// Backed by existing `/api/notes/vaults/:id/imports*` endpoints with both a
/// swipeable triage deck (swipe right = Accept, swipe left = Skip) and a searchable
/// list view for accepting, skipping, re-targeting categories, syncing sources,
/// running AI classification, and materializing approved items with live progress.
public struct NativeImportTriageView: View {
    public enum PresentationMode: String, CaseIterable, Identifiable {
        case deck = "Deck"
        case list = "List"
        public var id: String { rawValue }
    }

    @ObservedObject public var triageStore: NativeImportTriageStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile?
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let onOpenLandedNote: ((String) -> Void)?
    public let onDismiss: () -> Void

    @State private var mode: PresentationMode = .deck
    @State private var cardDragOffset: CGSize = .zero
    @State private var retargetingItem: NativeVaultImportItem?
    @State private var customCategoryInput: String = ""

    public init(
        triageStore: NativeImportTriageStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        vaultID: String,
        vaultName: String,
        hostID: String? = nil,
        onOpenLandedNote: ((String) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.triageStore = triageStore
        self.appLock = appLock
        self.profile = profile
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.onOpenLandedNote = onOpenLandedNote
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            Group {
                if appLock.isLocked {
                    lockedView
                } else {
                    VStack(spacing: 0) {
                        topControlsBar

                        if let job = triageStore.activeJob {
                            materializeJobBanner(job)
                        }

                        if let err = triageStore.errorMessage {
                            bannerStrip(icon: "exclamationmark.circle.fill", tint: PocketTheme.danger, text: err)
                        } else if let status = triageStore.statusMessage {
                            bannerStrip(icon: "checkmark.circle.fill", tint: PocketTheme.ok, text: status)
                        }

                        if triageStore.isLoading && triageStore.items.isEmpty {
                            VStack(spacing: 10) {
                                ProgressView()
                                Text("Loading import queue…")
                                    .font(.subheadline)
                                    .foregroundStyle(PocketTheme.textDim)
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        } else if mode == .deck {
                            swipeDeckBody
                        } else {
                            listBody
                        }
                    }
                    .background(PocketTheme.elevated)
                }
            }
            .navigationTitle("Import Triage · \(vaultName)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Menu {
                        if triageStore.cursors.isEmpty {
                            Text("No import sources configured")
                        } else {
                            ForEach(triageStore.cursors) { cursor in
                                Button {
                                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                                    Task {
                                        await triageStore.syncSource(
                                            sourceID: cursor.sourceId,
                                            mode: .incremental,
                                            profile: profile
                                        )
                                    }
                                } label: {
                                    Label("Sync \(cursor.sourceId)", systemImage: "arrow.triangle.2.circlepath")
                                }
                            }
                        }

                        Divider()

                        Button {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            Task {
                                await triageStore.classifyPending(profile: profile)
                            }
                        } label: {
                            Label("AI Classify Pending", systemImage: "sparkles")
                        }
                        .disabled(triageStore.isClassifying || triageStore.statusCounts.pending == 0)

                        Button {
                            HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                            Task {
                                await triageStore.startMaterialize(profile: profile)
                            }
                        } label: {
                            Label(
                                "Materialize Approved (\(triageStore.statusCounts.approved))",
                                systemImage: "square.and.arrow.down.on.square"
                            )
                        }
                        .disabled(triageStore.statusCounts.approved == 0 || triageStore.activeJob?.status == .running)
                    } label: {
                        Label("Actions", systemImage: "wand.and.stars")
                    }
                    .disabled(appLock.isLocked)
                    .accessibilityIdentifier("importTriage.actionsMenu")
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done", action: onDismiss)
                        .fontWeight(.semibold)
                        .accessibilityIdentifier("importTriage.doneButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("importTriage.sheet")
        .task(id: "\(profile?.id.uuidString ?? ""):\(hostID ?? "local"):\(vaultID)") {
            guard !appLock.isLocked else { return }
            await triageStore.load(
                profile: profile,
                vaultID: vaultID,
                vaultName: vaultName,
                hostID: hostID
            )
        }
        .onChange(of: triageStore.statusFilter) { _, _ in
            guard !appLock.isLocked else { return }
            Task {
                await triageStore.refresh(profile: profile)
            }
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                triageStore.setLocked(true)
                onDismiss()
            }
        }
        .sheet(item: Binding(
            get: { appLock.isLocked ? nil : retargetingItem },
            set: { retargetingItem = appLock.isLocked ? nil : $0 }
        )) { item in
            retargetCategorySheet(for: item)
        }
    }

    // MARK: - Controls & Status Filter

    private var topControlsBar: some View {
        VStack(spacing: 8) {
            HStack(spacing: 10) {
                Picker("View Mode", selection: $mode) {
                    ForEach(PresentationMode.allCases) { m in
                        Text(m.rawValue).tag(m)
                    }
                }
                .pickerStyle(.segmented)
                .frame(maxWidth: 180)
                .accessibilityIdentifier("importTriage.modePicker")

                Spacer()

                if triageStore.statusCounts.pending > 0 {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task { await triageStore.classifyPending(profile: profile) }
                    } label: {
                        HStack(spacing: 4) {
                            if triageStore.isClassifying {
                                ProgressView().controlSize(.mini)
                            } else {
                                Image(systemName: "sparkles")
                                    .font(.caption2.weight(.semibold))
                            }
                            Text("Classify")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(triageStore.isClassifying || appLock.isLocked)
                    .accessibilityIdentifier("importTriage.classifyButton")
                }

                if triageStore.statusCounts.approved > 0 {
                    Button {
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task { await triageStore.startMaterialize(profile: profile) }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "arrow.down.doc.fill")
                                .font(.caption2.weight(.semibold))
                            Text("Import (\(triageStore.statusCounts.approved))")
                                .font(.caption.weight(.semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(PocketTheme.ok, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(triageStore.activeJob?.status == .running || appLock.isLocked)
                    .accessibilityIdentifier("importTriage.materializeButton")
                }
            }
            .padding(.horizontal, 14)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(NativeVaultImportStatusFilter.allCases) { filter in
                        let isSelected = triageStore.statusFilter == filter
                        Button {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            triageStore.statusFilter = filter
                        } label: {
                            HStack(spacing: 4) {
                                Text(filter.displayName)
                                    .font(.caption.weight(.semibold))
                                if let count = countForFilter(filter) {
                                    Text("\(count)")
                                        .font(.caption2.monospacedDigit().weight(.bold))
                                        .opacity(0.85)
                                }
                            }
                            .foregroundStyle(isSelected ? .white : PocketTheme.text)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                isSelected ? PocketTheme.accent : PocketTheme.background,
                                in: Capsule()
                            )
                            .overlay(
                                Capsule().stroke(isSelected ? Color.clear : PocketTheme.border, lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("importTriage.filter.\(filter.rawValue)")
                    }
                }
                .padding(.horizontal, 14)
            }
        }
        .padding(.vertical, 10)
        .background(PocketTheme.background)
        .overlay(Divider(), alignment: .bottom)
    }

    // MARK: - Swipeable Triage Deck

    private var swipeDeckBody: some View {
        let cards = triageStore.deckItems
        return Group {
            if let topCard = cards.first {
                VStack(spacing: 16) {
                    Spacer(minLength: 8)

                    ZStack {
                        if cards.count > 1 {
                            triageCardView(cards[1], isTop: false)
                                .scaleEffect(0.95)
                                .offset(y: 12)
                                .opacity(0.6)
                        }

                        triageCardView(topCard, isTop: true)
                            .offset(x: cardDragOffset.width, y: cardDragOffset.height * 0.18)
                            .rotationEffect(.degrees(Double(cardDragOffset.width / 24)))
                            .overlay(alignment: .topLeading) {
                                if cardDragOffset.width > 32 {
                                    Text("APPROVE")
                                        .font(.caption.weight(.black))
                                        .foregroundStyle(PocketTheme.ok)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(PocketTheme.ok.opacity(0.15), in: RoundedRectangle(cornerRadius: 8))
                                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(PocketTheme.ok, lineWidth: 2))
                                        .padding(16)
                                }
                            }
                            .overlay(alignment: .topTrailing) {
                                if cardDragOffset.width < -32 {
                                    Text("SKIP")
                                        .font(.caption.weight(.black))
                                        .foregroundStyle(PocketTheme.danger)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 5)
                                        .background(PocketTheme.danger.opacity(0.15), in: RoundedRectangle(cornerRadius: 8))
                                        .overlay(RoundedRectangle(cornerRadius: 8).stroke(PocketTheme.danger, lineWidth: 2))
                                        .padding(16)
                                }
                            }
                            .gesture(
                                DragGesture(minimumDistance: 12)
                                    .onChanged { value in
                                        cardDragOffset = value.translation
                                    }
                                    .onEnded { value in
                                        if value.translation.width > 95 {
                                            commitDeckSwipe(accept: true, item: topCard)
                                        } else if value.translation.width < -95 {
                                            commitDeckSwipe(accept: false, item: topCard)
                                        } else {
                                            withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) {
                                                cardDragOffset = .zero
                                            }
                                        }
                                    }
                            )
                    }
                    .padding(.horizontal, 16)
                    .frame(maxWidth: 560)

                    HStack(spacing: 18) {
                        Button {
                            commitDeckSwipe(accept: false, item: topCard)
                        } label: {
                            Label("Skip", systemImage: "xmark")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.danger)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 12)
                                .background(PocketTheme.danger.opacity(0.12), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(triageStore.isMutating || appLock.isLocked)
                        .accessibilityIdentifier("importTriage.deck.skipButton")

                        Button {
                            customCategoryInput = topCard.effectiveCategory ?? ""
                            retargetingItem = topCard
                        } label: {
                            Label("Category", systemImage: "tag")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PocketTheme.accent)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 12)
                                .background(PocketTheme.accent.opacity(0.12), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(triageStore.isMutating || appLock.isLocked)
                        .accessibilityIdentifier("importTriage.deck.retargetButton")

                        Button {
                            commitDeckSwipe(accept: true, item: topCard)
                        } label: {
                            Label("Accept", systemImage: "checkmark")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 20)
                                .padding(.vertical, 12)
                                .background(PocketTheme.ok, in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(triageStore.isMutating || appLock.isLocked)
                        .accessibilityIdentifier("importTriage.deck.acceptButton")
                    }

                    Text("\(cards.count) item(s) remaining in \(triageStore.statusFilter.displayName.lowercased()) queue · Swipe right to accept, left to skip")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                        .padding(.bottom, 14)

                    Spacer(minLength: 4)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                emptyQueueState
            }
        }
    }

    private func triageCardView(_ item: NativeVaultImportItem, isTop: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Text(item.itemType.uppercased())
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(PocketTheme.accent)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(PocketTheme.accent.opacity(0.12), in: Capsule())

                if !item.collectionName.isEmpty {
                    Text(item.collectionName)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(1)
                }

                Spacer()

                if let category = item.effectiveCategory {
                    Label(category, systemImage: "folder")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.ok)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(PocketTheme.ok.opacity(0.12), in: Capsule())
                }
            }

            Text(item.title)
                .font(.headline)
                .foregroundStyle(PocketTheme.text)
                .lineLimit(3)

            if !item.author.isEmpty || item.publishedAt != nil {
                HStack(spacing: 6) {
                    if !item.author.isEmpty {
                        Text(item.author)
                    }
                    if let pub = item.publishedAt, !pub.isEmpty {
                        Text("· \(String(pub.prefix(10)))")
                    }
                }
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
            }

            if !item.excerpt.isEmpty {
                ScrollView {
                    Text(item.excerpt)
                        .font(.subheadline)
                        .foregroundStyle(PocketTheme.text)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(minHeight: 80, maxHeight: 190)
            }

            if let reason = item.reason, !reason.isEmpty {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "sparkles")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.accent)
                    Text(reason)
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                        .lineLimit(2)
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 8))
            }

            if !item.canonicalUrl.isEmpty {
                Text(item.canonicalUrl)
                    .font(.caption2.monospaced())
                    .foregroundStyle(PocketTheme.textDim)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 1)
        )
        .shadow(color: .black.opacity(isTop ? 0.08 : 0.03), radius: 12, y: 4)
        .accessibilityIdentifier("importTriage.card.\(item.id)")
    }

    // MARK: - List Mode

    private var listBody: some View {
        Group {
            if triageStore.items.isEmpty {
                emptyQueueState
            } else {
                List {
                    ForEach(triageStore.items) { item in
                        VStack(alignment: .leading, spacing: 5) {
                            HStack(spacing: 6) {
                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PocketTheme.text)
                                    .lineLimit(2)
                                Spacer()
                                statusPill(item.status)
                            }
                            if !item.excerpt.isEmpty {
                                Text(item.excerpt)
                                    .font(.caption)
                                    .foregroundStyle(PocketTheme.textDim)
                                    .lineLimit(2)
                            }
                            HStack(spacing: 8) {
                                Text(item.sourceId)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(PocketTheme.textDim)
                                if let cat = item.effectiveCategory {
                                    Text("→ \(cat)")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(PocketTheme.accent)
                                }
                                Spacer()
                                if let landed = item.landedPath, !landed.isEmpty, let onOpenLandedNote {
                                    Button("Open Note") {
                                        onOpenLandedNote(landed)
                                        onDismiss()
                                    }
                                    .font(.caption2.weight(.semibold))
                                } else if item.canRestorePurged {
                                    Button("Restore") {
                                        Task { await triageStore.restoreItem(item, profile: profile) }
                                    }
                                    .font(.caption2.weight(.semibold))
                                } else if item.isMutable {
                                    Button("Category") {
                                        customCategoryInput = item.effectiveCategory ?? ""
                                        retargetingItem = item
                                    }
                                    .font(.caption2.weight(.semibold))
                                }
                            }
                        }
                        .padding(.vertical, 3)
                        .swipeActions(edge: .leading, allowsFullSwipe: false) {
                            if item.isMutable && !item.canRestorePurged {
                                Button {
                                    HapticsManager.shared.trigger(.success, isLocked: appLock.isLocked)
                                    Task { await triageStore.acceptItem(item, profile: profile) }
                                } label: {
                                    Label("Accept", systemImage: "checkmark")
                                }
                                .tint(PocketTheme.ok)
                            }
                        }
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if item.isMutable {
                                Button(role: .destructive) {
                                    HapticsManager.shared.trigger(.warning, isLocked: appLock.isLocked)
                                    Task { await triageStore.skipItem(item, profile: profile) }
                                } label: {
                                    Label("Skip", systemImage: "xmark")
                                }
                            }
                        }
                        .accessibilityIdentifier("importTriage.row.\(item.id)")
                    }
                }
                .listStyle(.insetGrouped)
                .refreshable {
                    await triageStore.refresh(profile: profile)
                }
            }
        }
    }

    private func retargetCategorySheet(for item: NativeVaultImportItem) -> some View {
        NavigationStack {
            Form {
                Section("Item") {
                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                }
                Section("Destination Category") {
                    TextField("e.g. systems, ai, papers", text: $customCategoryInput)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled(true)
                        .accessibilityIdentifier("importTriage.categoryField")
                    if !triageStore.knownCategories.isEmpty {
                        ForEach(triageStore.knownCategories, id: \.self) { cat in
                            Button {
                                customCategoryInput = cat
                            } label: {
                                HStack {
                                    Text(cat)
                                        .foregroundStyle(PocketTheme.text)
                                    Spacer()
                                    if customCategoryInput == cat {
                                        Image(systemName: "checkmark")
                                            .foregroundStyle(PocketTheme.accent)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Re-target Category")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Cancel") { retargetingItem = nil }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Save") {
                        let targetCat = customCategoryInput.trimmingCharacters(in: .whitespacesAndNewlines)
                        retargetingItem = nil
                        Task {
                            await triageStore.retargetItem(
                                item,
                                chosenCategory: targetCat.isEmpty ? nil : targetCat,
                                profile: profile
                            )
                        }
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("importTriage.saveCategoryButton")
                }
            }
        }
        .preferredColorScheme(.light)
    }

    private func materializeJobBanner(_ job: NativeVaultImportJobProgress) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image(systemName: job.status == .running ? "arrow.triangle.2.circlepath" : (job.status == .completed ? "checkmark.seal.fill" : "exclamationmark.triangle.fill"))
                    .foregroundStyle(job.status == .failed ? PocketTheme.danger : PocketTheme.accent)
                Text(
                    job.status == .running
                        ? "Materializing \(job.processed)/\(job.total)…"
                        : "Materialized \(job.succeeded)/\(job.total) note(s)"
                )
                .font(.caption.weight(.semibold))
                .foregroundStyle(PocketTheme.text)
                Spacer()
                if let firstLanded = job.landedPaths.first, let onOpenLandedNote {
                    Button("Open Note") {
                        onOpenLandedNote(firstLanded)
                        onDismiss()
                    }
                    .font(.caption2.weight(.semibold))
                }
            }
            ProgressView(value: job.fractionComplete)
                .tint(job.status == .failed ? PocketTheme.danger : PocketTheme.ok)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(PocketTheme.accent.opacity(0.08))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("importTriage.jobBanner")
    }

    private func bannerStrip(icon: String, tint: Color, text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon).foregroundStyle(tint)
            Text(text).font(.caption).foregroundStyle(PocketTheme.text)
            Spacer()
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(tint.opacity(0.10))
    }

    private func statusPill(_ status: NativeVaultImportItemStatus) -> some View {
        let color: Color
        switch status {
        case .approved, .imported: color = PocketTheme.ok
        case .pending: color = PocketTheme.accent
        case .skipped: color = PocketTheme.textDim
        case .deletedUpstream: color = PocketTheme.danger
        }
        return Text(status.displayName)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule())
    }

    private func commitDeckSwipe(accept: Bool, item: NativeVaultImportItem) {
        guard !appLock.isLocked else { return }
        HapticsManager.shared.trigger(accept ? .success : .warning, isLocked: appLock.isLocked)
        withAnimation(.easeOut(duration: 0.16)) {
            cardDragOffset = CGSize(width: accept ? 320 : -320, height: 0)
        }
        Task {
            try? await Task.sleep(nanoseconds: 120_000_000)
            cardDragOffset = .zero
            if accept {
                await triageStore.acceptItem(item, profile: profile)
            } else {
                await triageStore.skipItem(item, profile: profile)
            }
        }
    }

    private func countForFilter(_ filter: NativeVaultImportStatusFilter) -> Int? {
        switch filter {
        case .pending: return triageStore.statusCounts.pending
        case .approved: return triageStore.statusCounts.approved
        case .skipped: return triageStore.statusCounts.skipped
        case .imported: return triageStore.statusCounts.imported
        case .all: return nil
        }
    }

    private var emptyQueueState: some View {
        VStack(spacing: 10) {
            Image(systemName: "tray.and.arrow.down")
                .font(.system(size: 36))
                .foregroundStyle(PocketTheme.textDim)
            Text("No \(triageStore.statusFilter.displayName.lowercased()) imports")
                .font(.headline)
                .foregroundStyle(PocketTheme.text)
            Text("Sync configured sources or switch filters to review approved, skipped, or imported items.")
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 300)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("importTriage.emptyState")
    }

    private var lockedView: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.title)
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to triage Knowledge Studio imports.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
#endif
