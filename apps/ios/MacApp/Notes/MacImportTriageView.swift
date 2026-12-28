#if os(macOS)
import AppKit
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Knowledge Studio Import Triage Queue (`PA-423`, mirrors iOS `PA-402`
/// `NativeImportTriageView`).
///
/// Reuses `NativeImportTriageStore` and `NativeImportTriageClient` over existing
/// `/api/notes/vaults/:id/imports*` endpoints:
/// - **Deck** (swipe or Accept/Skip/Category controls) and **List** views
/// - Status filter pills (`Pending`, `Approved`, `Skipped`, `Imported`, `All`) + search
/// - Source sync menu, AI classification, and materialization job progress polling
/// - Strictly gated by `AppLockPolicy` and wiped immediately on lock, logout, switch, or delete
public struct MacImportTriageView: View {
    public enum PresentationMode: String, CaseIterable, Identifiable {
        case deck = "Deck"
        case list = "List"
        public var id: String { rawValue }
    }

    @ObservedObject var appState: MacAppState
    @ObservedObject var triageStore: NativeImportTriageStore

    public let profile: ServerProfile?
    public let request: MacImportTriageRequest
    public let onOpenLandedNote: ((String) -> Void)?
    public let onDismiss: () -> Void

    @State private var mode: PresentationMode = .deck
    @State private var cardDragOffset: CGSize = .zero
    @State private var retargetingItem: NativeVaultImportItem?
    @State private var customCategoryInput: String = ""

    public init(
        appState: MacAppState,
        triageStore: NativeImportTriageStore,
        profile: ServerProfile?,
        request: MacImportTriageRequest,
        onOpenLandedNote: ((String) -> Void)? = nil,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.triageStore = triageStore
        self.profile = profile
        self.request = request
        self.onOpenLandedNote = onOpenLandedNote
        self.onDismiss = onDismiss
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if appState.isLocked {
                lockedView
            } else {
                filterBar

                if let job = triageStore.activeJob {
                    materializeJobBanner(job)
                }

                if let err = triageStore.errorMessage {
                    bannerStrip(icon: "exclamationmark.circle.fill", tint: .red, text: err)
                } else if let status = triageStore.statusMessage {
                    bannerStrip(icon: "checkmark.circle.fill", tint: .green, text: status)
                }

                if triageStore.isLoading && triageStore.items.isEmpty {
                    VStack(spacing: 10) {
                        ProgressView()
                        Text("Loading import queue…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if mode == .deck {
                    deckBody
                } else {
                    listBody
                }
            }
        }
        .frame(minWidth: 740, idealWidth: 880, minHeight: 540, idealHeight: 660)
        .background(Color(nsColor: .windowBackgroundColor))
        .accessibilityIdentifier("macImportTriage.sheet")
        .task(id: "\(profile?.id.uuidString ?? "none"):\(request.id)") {
            guard !appState.isLocked,
                  AppLockPolicy.allowsImportTriagePresentation(isLocked: appState.isLocked) else {
                triageStore.setLocked(appState.isLocked)
                onDismiss()
                return
            }
            await triageStore.load(
                profile: profile,
                vaultID: request.vaultID,
                vaultName: request.vaultName,
                hostID: request.hostID
            )
        }
        .onChange(of: triageStore.statusFilter) { _, _ in
            guard !appState.isLocked else { return }
            Task { @MainActor in
                await triageStore.refresh(profile: profile)
            }
        }
        .onChange(of: appState.isLocked) { _, locked in
            if locked {
                clearTransientState()
                triageStore.setLocked(true)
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
        .sheet(item: Binding(
            get: { appState.isLocked ? nil : retargetingItem },
            set: { retargetingItem = appState.isLocked ? nil : $0 }
        )) { item in
            retargetCategorySheet(for: item)
        }
    }

    private func clearTransientState() {
        cardDragOffset = .zero
        retargetingItem = nil
        customCategoryInput = ""
    }

    // MARK: - Header & Filter Controls

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "tray.and.arrow.down.fill")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            VStack(alignment: .leading, spacing: 1) {
                Text("Import Triage")
                    .font(.headline)
                Text(request.vaultName)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            if let profile, let hostID = request.hostID,
               let badge = HostColorTagResolver.resolveBadge(for: profile, hostID: hostID) {
                MacHostColorBadgePill(badge: badge, compact: true)
            }

            Spacer()

            Picker("View Mode", selection: $mode) {
                ForEach(PresentationMode.allCases) { m in
                    Text(m.rawValue).tag(m)
                }
            }
            .pickerStyle(.segmented)
            .frame(width: 140)
            .accessibilityIdentifier("macImportTriage.modePicker")

            Menu {
                if triageStore.cursors.isEmpty {
                    Text("No import sources configured")
                } else {
                    ForEach(triageStore.cursors) { cursor in
                        Button {
                            Task { @MainActor in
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
                    Task { @MainActor in
                        await triageStore.classifyPending(profile: profile)
                    }
                } label: {
                    Label("AI Classify Pending", systemImage: "sparkles")
                }
                .disabled(triageStore.isClassifying || triageStore.statusCounts.pending == 0)

                Button {
                    Task { @MainActor in
                        await triageStore.startMaterialize(profile: profile)
                    }
                } label: {
                    Label("Materialize Approved (\(triageStore.statusCounts.approved))", systemImage: "square.and.arrow.down.on.square")
                }
                .disabled(triageStore.statusCounts.approved == 0 || triageStore.activeJob?.status == .running)
            } label: {
                Label("Actions", systemImage: "wand.and.stars")
                    .font(.caption.weight(.semibold))
            }
            .controlSize(.small)
            .disabled(appState.isLocked)
            .accessibilityIdentifier("macImportTriage.actionsMenu")

            Button {
                guard !appState.isLocked else { return }
                Task { @MainActor in
                    await triageStore.refresh(profile: profile)
                }
            } label: {
                if triageStore.isLoading {
                    ProgressView().controlSize(.mini)
                } else {
                    Image(systemName: "arrow.clockwise")
                }
            }
            .buttonStyle(.borderless)
            .disabled(appState.isLocked || triageStore.isLoading)
            .help("Refresh import queue")

            Button("Done", action: onDismiss)
                .keyboardShortcut(.escape, modifiers: [])
                .accessibilityIdentifier("macImportTriage.doneButton")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color(nsColor: .controlBackgroundColor))
    }

    private var filterBar: some View {
        HStack(spacing: 10) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(NativeVaultImportStatusFilter.allCases) { filter in
                        let isSelected = triageStore.statusFilter == filter
                        Button {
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
                            .foregroundStyle(isSelected ? Color.white : Color.primary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(
                                isSelected ? Color.accentColor : Color(nsColor: .textBackgroundColor),
                                in: Capsule()
                            )
                            .overlay(
                                Capsule().stroke(isSelected ? Color.clear : Color(nsColor: .separatorColor), lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("macImportTriage.filter.\(filter.rawValue)")
                    }
                }
            }

            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                TextField("Search imports…", text: $triageStore.searchQuery)
                    .textFieldStyle(.plain)
                    .font(.caption)
                    .frame(width: 170)
                    .onSubmit {
                        Task { @MainActor in
                            await triageStore.refresh(profile: profile)
                        }
                    }
                    .accessibilityIdentifier("macImportTriage.searchField")
                if !triageStore.searchQuery.isEmpty {
                    Button {
                        triageStore.searchQuery = ""
                        Task { @MainActor in
                            await triageStore.refresh(profile: profile)
                        }
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color(nsColor: .separatorColor), lineWidth: 1))

            if triageStore.statusCounts.pending > 0 {
                Button {
                    Task { @MainActor in
                        await triageStore.classifyPending(profile: profile)
                    }
                } label: {
                    HStack(spacing: 4) {
                        if triageStore.isClassifying {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: "sparkles")
                        }
                        Text("Classify")
                            .font(.caption.weight(.semibold))
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(triageStore.isClassifying || appState.isLocked)
                .accessibilityIdentifier("macImportTriage.classifyButton")
            }

            if triageStore.statusCounts.approved > 0 {
                Button {
                    Task { @MainActor in
                        await triageStore.startMaterialize(profile: profile)
                    }
                } label: {
                    Label("Import (\(triageStore.statusCounts.approved))", systemImage: "arrow.down.doc.fill")
                        .font(.caption.weight(.semibold))
                }
                .buttonStyle(.borderedProminent)
                .tint(.green)
                .controlSize(.small)
                .disabled(triageStore.activeJob?.status == .running || appState.isLocked)
                .accessibilityIdentifier("macImportTriage.materializeButton")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Color(nsColor: .controlBackgroundColor).opacity(0.65))
        .overlay(Divider(), alignment: .bottom)
    }

    // MARK: - Deck View

    private var deckBody: some View {
        let cards = triageStore.deckItems
        return Group {
            if let topCard = cards.first {
                VStack(spacing: 16) {
                    Spacer(minLength: 6)

                    ZStack {
                        if cards.count > 1 {
                            triageCardView(cards[1], isTop: false)
                                .scaleEffect(0.95)
                                .offset(y: 12)
                                .opacity(0.55)
                                .allowsHitTesting(false)
                        }

                        triageCardView(topCard, isTop: true)
                            .offset(x: cardDragOffset.width, y: cardDragOffset.height * 0.16)
                            .rotationEffect(.degrees(Double(cardDragOffset.width / 26.0)))
                            .overlay(alignment: .topLeading) {
                                if cardDragOffset.width > 36 {
                                    Text("APPROVE")
                                        .font(.caption.weight(.black))
                                        .foregroundStyle(.green)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 4)
                                        .background(Color.green.opacity(0.15), in: RoundedRectangle(cornerRadius: 6))
                                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.green, lineWidth: 2))
                                        .padding(16)
                                }
                            }
                            .overlay(alignment: .topTrailing) {
                                if cardDragOffset.width < -36 {
                                    Text("SKIP")
                                        .font(.caption.weight(.black))
                                        .foregroundStyle(.red)
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 4)
                                        .background(Color.red.opacity(0.15), in: RoundedRectangle(cornerRadius: 6))
                                        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.red, lineWidth: 2))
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
                                            commitDeckAction(accept: true, item: topCard)
                                        } else if value.translation.width < -95 {
                                            commitDeckAction(accept: false, item: topCard)
                                        } else {
                                            withAnimation(.spring(response: 0.25, dampingFraction: 0.8)) {
                                                cardDragOffset = .zero
                                            }
                                        }
                                    }
                            )
                    }
                    .frame(maxWidth: 620)
                    .padding(.horizontal, 24)

                    HStack(spacing: 14) {
                        Button {
                            commitDeckAction(accept: false, item: topCard)
                        } label: {
                            Label("Skip", systemImage: "xmark")
                                .font(.subheadline.weight(.semibold))
                                .frame(minWidth: 96)
                        }
                        .buttonStyle(.bordered)
                        .tint(.red)
                        .disabled(triageStore.isMutating || appState.isLocked)
                        .accessibilityIdentifier("macImportTriage.deck.skipButton")

                        Button {
                            customCategoryInput = topCard.effectiveCategory ?? ""
                            retargetingItem = topCard
                        } label: {
                            Label("Category…", systemImage: "tag")
                                .font(.subheadline.weight(.semibold))
                                .frame(minWidth: 108)
                        }
                        .buttonStyle(.bordered)
                        .disabled(triageStore.isMutating || appState.isLocked)
                        .accessibilityIdentifier("macImportTriage.deck.retargetButton")

                        Button {
                            commitDeckAction(accept: true, item: topCard)
                        } label: {
                            Label("Accept", systemImage: "checkmark")
                                .font(.subheadline.weight(.semibold))
                                .frame(minWidth: 104)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.green)
                        .disabled(triageStore.isMutating || appState.isLocked)
                        .accessibilityIdentifier("macImportTriage.deck.acceptButton")
                    }

                    Text("\(cards.count) item\(cards.count == 1 ? "" : "s") remaining in \(triageStore.statusFilter.displayName.lowercased()) queue · Drag right to accept, left to skip")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .padding(.bottom, 10)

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
                    .foregroundStyle(Color.accentColor)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(Color.accentColor.opacity(0.12), in: Capsule())

                if !item.collectionName.isEmpty {
                    Text(item.collectionName)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer()

                if let category = item.effectiveCategory {
                    Label(category, systemImage: "folder")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.green)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(Color.green.opacity(0.12), in: Capsule())
                }
            }

            Text(item.title)
                .font(.title3.weight(.bold))
                .lineLimit(3)
                .textSelection(.enabled)

            if !item.author.isEmpty || item.publishedAt != nil {
                HStack(spacing: 6) {
                    if !item.author.isEmpty {
                        Text(item.author)
                    }
                    if let pub = item.publishedAt, !pub.isEmpty {
                        Text("· \(String(pub.prefix(10)))")
                    }
                    Text("· \(item.sourceId)")
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }

            if !item.excerpt.isEmpty {
                ScrollView {
                    Text(item.excerpt)
                        .font(.body)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .frame(minHeight: 90, maxHeight: 200)
            }

            if let reason = item.reason, !reason.isEmpty {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "sparkles")
                        .font(.caption2)
                        .foregroundStyle(Color.accentColor)
                        .padding(.top, 2)
                    Text(reason)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(3)
                }
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
            }

            if !item.canonicalUrl.isEmpty {
                Text(item.canonicalUrl)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
            }
        }
        .padding(20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .stroke(Color(nsColor: .separatorColor), lineWidth: 1)
        )
        .shadow(color: .black.opacity(isTop ? 0.08 : 0.03), radius: 12, y: 4)
        .accessibilityIdentifier("macImportTriage.card.\(item.id)")
    }

    // MARK: - List View

    private var listBody: some View {
        Group {
            if triageStore.items.isEmpty {
                emptyQueueState
            } else {
                List {
                    ForEach(triageStore.items) { item in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 8) {
                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(2)
                                Spacer()
                                statusPill(item.status)
                            }
                            if !item.excerpt.isEmpty {
                                Text(item.excerpt)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                            HStack(spacing: 8) {
                                Text(item.sourceId)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                                if let cat = item.effectiveCategory {
                                    Text("→ \(cat)")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                }
                                Spacer()
                                if let landed = item.landedPath, !landed.isEmpty, let onOpenLandedNote {
                                    Button("Open Note") {
                                        onOpenLandedNote(landed)
                                        onDismiss()
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)
                                } else if item.canRestorePurged {
                                    Button("Restore") {
                                        Task { @MainActor in
                                            _ = await triageStore.restoreItem(item, profile: profile)
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)
                                    .disabled(triageStore.isMutating || appState.isLocked)
                                } else if item.isMutable {
                                    Button("Category…") {
                                        customCategoryInput = item.effectiveCategory ?? ""
                                        retargetingItem = item
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)
                                    .disabled(triageStore.isMutating || appState.isLocked)

                                    Button("Skip", role: .destructive) {
                                        Task { @MainActor in
                                            _ = await triageStore.skipItem(item, profile: profile)
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.mini)
                                    .disabled(triageStore.isMutating || appState.isLocked)

                                    Button("Accept") {
                                        Task { @MainActor in
                                            _ = await triageStore.acceptItem(item, profile: profile)
                                        }
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(.green)
                                    .controlSize(.mini)
                                    .disabled(triageStore.isMutating || appState.isLocked)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                        .accessibilityIdentifier("macImportTriage.row.\(item.id)")
                    }
                }
                .listStyle(.inset)
            }
        }
    }

    // MARK: - Category Re-Target Sheet

    private func retargetCategorySheet(for item: NativeVaultImportItem) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Re-target Category")
                .font(.headline)

            Text(item.title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
                .lineLimit(2)

            TextField("e.g. systems, ai, papers", text: $customCategoryInput)
                .textFieldStyle(.roundedBorder)
                .accessibilityIdentifier("macImportTriage.categoryField")

            if !triageStore.knownCategories.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Existing Categories")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    ScrollView {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 110), spacing: 6)], alignment: .leading, spacing: 6) {
                            ForEach(triageStore.knownCategories, id: \.self) { cat in
                                Button {
                                    customCategoryInput = cat
                                } label: {
                                    HStack(spacing: 4) {
                                        Text(cat)
                                            .font(.caption)
                                            .lineLimit(1)
                                        if customCategoryInput == cat {
                                            Image(systemName: "checkmark")
                                                .font(.caption2.weight(.bold))
                                        }
                                    }
                                    .frame(maxWidth: .infinity)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 5)
                                    .background(
                                        customCategoryInput == cat
                                            ? Color.accentColor.opacity(0.18)
                                            : Color(nsColor: .controlBackgroundColor),
                                        in: RoundedRectangle(cornerRadius: 6)
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .frame(maxHeight: 150)
                }
            }

            HStack {
                Button("Clear Override") {
                    retargetingItem = nil
                    Task { @MainActor in
                        _ = await triageStore.retargetItem(item, chosenCategory: nil, profile: profile)
                    }
                }
                .controlSize(.small)

                Spacer()

                Button("Cancel") {
                    retargetingItem = nil
                }
                .keyboardShortcut(.escape, modifiers: [])

                Button("Save") {
                    let trimmed = customCategoryInput.trimmingCharacters(in: .whitespacesAndNewlines)
                    retargetingItem = nil
                    Task { @MainActor in
                        _ = await triageStore.retargetItem(
                            item,
                            chosenCategory: trimmed.isEmpty ? nil : trimmed,
                            profile: profile
                        )
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .accessibilityIdentifier("macImportTriage.saveCategoryButton")
            }
        }
        .padding(18)
        .frame(width: 420)
    }

    // MARK: - Banners & Helpers

    private func materializeJobBanner(_ job: NativeVaultImportJobProgress) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Image(systemName: job.status == .running ? "arrow.triangle.2.circlepath" : (job.status == .completed ? "checkmark.seal.fill" : "exclamationmark.triangle.fill"))
                    .foregroundStyle(job.status == .failed ? Color.red : Color.accentColor)
                Text(
                    job.status == .running
                        ? "Materializing \(job.processed)/\(job.total)…"
                        : "Materialized \(job.succeeded)/\(job.total) note(s)"
                )
                .font(.caption.weight(.semibold))
                Spacer()
                if let firstLanded = job.landedPaths.first, let onOpenLandedNote {
                    Button("Open Note") {
                        onOpenLandedNote(firstLanded)
                        onDismiss()
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.mini)
                }
            }
            ProgressView(value: job.fractionComplete)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Color.accentColor.opacity(0.08))
        .overlay(Divider(), alignment: .bottom)
        .accessibilityIdentifier("macImportTriage.jobBanner")
    }

    private func bannerStrip(icon: String, tint: Color, text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon).foregroundStyle(tint)
            Text(text).font(.caption)
            Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(tint.opacity(0.10))
        .overlay(Divider(), alignment: .bottom)
    }

    private func statusPill(_ status: NativeVaultImportItemStatus) -> some View {
        let color: Color
        switch status {
        case .approved, .imported: color = .green
        case .pending: color = .accentColor
        case .skipped: color = .secondary
        case .deletedUpstream: color = .red
        }
        return Text(status.displayName)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(color.opacity(0.12), in: Capsule())
    }

    private func commitDeckAction(accept: Bool, item: NativeVaultImportItem) {
        guard !appState.isLocked else { return }
        withAnimation(.easeOut(duration: 0.14)) {
            cardDragOffset = CGSize(width: accept ? 260 : -260, height: 0)
        }
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 100_000_000)
            cardDragOffset = .zero
            if accept {
                _ = await triageStore.acceptItem(item, profile: profile)
            } else {
                _ = await triageStore.skipItem(item, profile: profile)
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
                .foregroundStyle(.secondary)
            Text("No \(triageStore.statusFilter.displayName.lowercased()) imports")
                .font(.headline)
            Text("Sync configured sources from the Actions menu or switch filters to review approved, skipped, or imported items.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 360)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityIdentifier("macImportTriage.emptyState")
    }

    private var lockedView: some View {
        VStack(spacing: 10) {
            Image(systemName: "lock.fill")
                .font(.title)
                .foregroundStyle(.secondary)
            Text("Unlock PocketAgent to triage Knowledge Studio imports.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
#endif
