#if canImport(UIKit)
import PocketAgentCore
import SwiftUI
import UIKit

/// Unified 120 Hz Native Global Search sheet across Fleet chat transcripts and
/// Notes vaults (`PA-399`, `FreeDev` / `FreeRelease` / `PaidRelease`).
///
/// Privacy & resilience invariants:
/// - Queries and result snippets stay strictly in memory inside `NativeGlobalSearchStore`
///   and are wiped immediately on dismiss, App Lock, logout, server switch, or deletion.
/// - Renders `<mark>…</mark>` match snippets strictly as plain SwiftUI `Text` runs
///   (never raw HTML).
/// - Displays partial-host offline/unsupported Hub notices calmly without discarding
///   healthy hosts' results.
public struct NativeGlobalSearchView: View {
    @ObservedObject public var searchStore: NativeGlobalSearchStore
    @ObservedObject public var appLock: AppLockManager

    public let profile: ServerProfile
    public let knownHosts: [FleetHostItem]
    public let knownVaultNames: [String]
    public let onSelectTranscriptHit: (NativeGlobalSearchTranscriptHit) -> Void
    public let onSelectNoteHit: (NativeGlobalSearchNoteHit) -> Void
    public let onOpenFullWebView: (String, WebViewHandoffReason) -> Void
    public let onDismiss: () -> Void

    @FocusState private var isSearchFocused: Bool

    public init(
        searchStore: NativeGlobalSearchStore,
        appLock: AppLockManager,
        profile: ServerProfile,
        knownHosts: [FleetHostItem] = [],
        knownVaultNames: [String] = [],
        onSelectTranscriptHit: @escaping (NativeGlobalSearchTranscriptHit) -> Void,
        onSelectNoteHit: @escaping (NativeGlobalSearchNoteHit) -> Void,
        onOpenFullWebView: @escaping (String, WebViewHandoffReason) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.searchStore = searchStore
        self.appLock = appLock
        self.profile = profile
        self.knownHosts = knownHosts
        self.knownVaultNames = knownVaultNames
        self.onSelectTranscriptHit = onSelectTranscriptHit
        self.onSelectNoteHit = onSelectNoteHit
        self.onOpenFullWebView = onOpenFullWebView
        self.onDismiss = onDismiss
    }

    private var availableVaultNames: [String] {
        var seen = Set<String>()
        var combined: [String] = []
        for name in knownVaultNames + searchStore.discoveredVaultNames {
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            if seen.insert(trimmed.lowercased()).inserted {
                combined.append(trimmed)
            }
        }
        return combined.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
    }

    private var hostFilterOptions: [(id: String, label: String, online: Bool)] {
        var byID: [String: (id: String, label: String, online: Bool)] = [:]
        for host in knownHosts {
            byID[host.id] = (id: host.id, label: host.label, online: host.online)
        }
        for hit in searchStore.transcriptHits {
            if let hid = hit.hostID, !hid.isEmpty, byID[hid] == nil {
                byID[hid] = (id: hid, label: hit.hostLabel ?? hid, online: true)
            }
        }
        for hit in searchStore.noteHits {
            if let hid = hit.hostID, !hid.isEmpty, byID[hid] == nil {
                byID[hid] = (id: hid, label: hit.hostLabel ?? hid, online: true)
            }
        }
        return byID.values.sorted {
            $0.label.localizedCaseInsensitiveCompare($1.label) == .orderedAscending
        }
    }

    public var body: some View {
        NavigationStack {
            Group {
                if appLock.isLocked || !AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appLock.isLocked) {
                    Color.clear
                } else {
                    VStack(spacing: 0) {
                        searchInputBar
                        Divider()
                        filterChipRows
                        Divider()
                        resultsContent
                    }
                    .background(PocketTheme.elevated)
                }
            }
            .navigationTitle("Global Search")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") {
                        searchStore.clearAll()
                        onDismiss()
                    }
                    .keyboardShortcut(.escape, modifiers: [])
                    .accessibilityIdentifier("globalSearch.closeButton")
                }

                if searchStore.currentOptions.hasActiveFilters {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Reset") {
                            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                            searchStore.resetFilters(profile: profile)
                        }
                        .font(.subheadline)
                        .accessibilityIdentifier("globalSearch.resetFiltersButton")
                    }
                }
            }
        }
        .tint(PocketTheme.accent)
        .preferredColorScheme(.light)
        .accessibilityIdentifier("globalSearch.sheet")
        .task(id: profile.id) {
            guard !appLock.isLocked else {
                searchStore.clearAll()
                onDismiss()
                return
            }
            searchStore.seedKnownVaultNames(knownVaultNames)
            isSearchFocused = true
            if !searchStore.trimmedQuery.isEmpty {
                await searchStore.searchImmediately(profile: profile)
            }
            await searchStore.refreshTranscriptStatus(
                profile: profile,
                hostID: searchStore.selectedHostID
            )
        }
        .onChange(of: searchStore.query) { _, _ in
            searchStore.scheduleSearch(profile: profile)
        }
        .onChange(of: searchStore.scope) { _, _ in
            triggerImmediateFilterSearch()
        }
        .onChange(of: searchStore.selectedHostID) { _, newHostID in
            triggerImmediateFilterSearch()
            Task { @MainActor in
                await searchStore.refreshTranscriptStatus(profile: profile, hostID: newHostID)
            }
        }
        .onChange(of: searchStore.agentFilter) { _, _ in
            triggerImmediateFilterSearch()
        }
        .onChange(of: searchStore.vaultFilter) { _, _ in
            triggerImmediateFilterSearch()
        }
        .onChange(of: searchStore.dateWindow) { _, _ in
            triggerImmediateFilterSearch()
        }
        .onChange(of: searchStore.sort) { _, _ in
            triggerImmediateFilterSearch()
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                searchStore.clearAll()
                onDismiss()
            }
        }
        .onDisappear {
            searchStore.clearAll()
        }
    }

    private func triggerImmediateFilterSearch() {
        guard !appLock.isLocked, !searchStore.trimmedQuery.isEmpty else { return }
        Task { @MainActor in
            await searchStore.searchImmediately(profile: profile)
        }
    }

    // MARK: - Search Input Bar

    private var searchInputBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(PocketTheme.accent)
                .accessibilityHidden(true)

            TextField(
                profile.kind == .hub
                    ? "Search Fleet transcripts & Notes vaults…"
                    : "Search chat transcripts & Notes vaults…",
                text: $searchStore.query
            )
            .font(.body)
            .foregroundStyle(PocketTheme.text)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled(true)
            .submitLabel(.search)
            .focused($isSearchFocused)
            .onSubmit {
                Task { @MainActor in
                    await searchStore.searchImmediately(profile: profile)
                }
            }
            .accessibilityIdentifier("globalSearch.searchField")

            if searchStore.isSearching {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityIdentifier("globalSearch.loadingSpinner")
            }

            if !searchStore.query.isEmpty {
                Button {
                    searchStore.query = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(PocketTheme.textDim)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
                .accessibilityIdentifier("globalSearch.clearButton")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
        .background(PocketTheme.background)
    }

    // MARK: - Structured Filter Chips

    private var filterChipRows: some View {
        VStack(alignment: .leading, spacing: 8) {
            // Row 1: Scope (All | Chats | Notes) + Sort (Relevance | Newest) + Date window
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(NativeGlobalSearchScope.allCases) { scope in
                        filterChip(
                            title: scope.title,
                            isSelected: searchStore.scope == scope,
                            identifier: "globalSearch.scope.\(scope.rawValue)"
                        ) {
                            searchStore.scope = scope
                        }
                    }

                    if searchStore.scope.includesTranscripts {
                        Divider()
                            .frame(height: 18)

                        ForEach(NativeGlobalSearchDateWindow.allCases) { window in
                            filterChip(
                                title: window.title,
                                isSelected: searchStore.dateWindow == window,
                                tint: PocketTheme.text,
                                identifier: "globalSearch.date.\(window.rawValue)"
                            ) {
                                searchStore.dateWindow = window
                            }
                        }

                        Divider()
                            .frame(height: 18)

                        Menu {
                            ForEach(NativeGlobalSearchSort.allCases) { sortOption in
                                Button {
                                    HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
                                    searchStore.sort = sortOption
                                } label: {
                                    if searchStore.sort == sortOption {
                                        Label(sortOption.title, systemImage: "checkmark")
                                    } else {
                                        Text(sortOption.title)
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.up.arrow.down")
                                    .font(.caption2)
                                Text(searchStore.sort.title)
                                    .font(.caption.weight(.medium))
                            }
                            .foregroundStyle(PocketTheme.text)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(PocketTheme.background, in: Capsule())
                            .overlay(
                                Capsule().stroke(PocketTheme.borderStrong, lineWidth: 0.75)
                            )
                        }
                        .accessibilityIdentifier("globalSearch.sortMenu")
                    }
                }
                .padding(.horizontal, 14)
            }

            // Row 2 (Hub mode): Host filter chips with HostColorTag accents
            if profile.kind == .hub && !hostFilterOptions.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 7) {
                        filterChip(
                            title: "All Hosts",
                            isSelected: searchStore.selectedHostID == nil,
                            identifier: "globalSearch.host.all"
                        ) {
                            searchStore.selectedHostID = nil
                        }
                        ForEach(hostFilterOptions, id: \.id) { host in
                            let tag = HostColorTagResolver.resolveTag(for: profile, hostID: host.id)
                            let dotColor = tag?.swiftUIColor() ?? (host.online ? PocketTheme.ok : PocketTheme.textDim)
                            filterChip(
                                title: host.label,
                                isSelected: searchStore.selectedHostID == host.id,
                                leadingDotColor: dotColor,
                                identifier: "globalSearch.host.\(host.id)"
                            ) {
                                searchStore.selectedHostID = (searchStore.selectedHostID == host.id) ? nil : host.id
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                }
            }

            // Row 3: Agent filter (when Chats included) & Vault filter (when Notes included)
            let showAgents = searchStore.scope.includesTranscripts
            let vaults = searchStore.scope.includesNotes ? availableVaultNames : []
            if showAgents || !vaults.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 7) {
                        if showAgents {
                            ForEach(NativeGlobalSearchAgentFilter.allCases) { agent in
                                filterChip(
                                    title: agent.title,
                                    isSelected: searchStore.agentFilter == agent,
                                    identifier: "globalSearch.agent.\(agent.rawValue)"
                                ) {
                                    searchStore.agentFilter = agent
                                }
                            }
                        }

                        if showAgents && !vaults.isEmpty {
                            Divider()
                                .frame(height: 18)
                        }

                        if !vaults.isEmpty {
                            filterChip(
                                title: "All Vaults",
                                isSelected: searchStore.vaultFilter == nil,
                                identifier: "globalSearch.vault.all"
                            ) {
                                searchStore.vaultFilter = nil
                            }
                            ForEach(vaults, id: \.self) { vaultName in
                                filterChip(
                                    title: vaultName,
                                    isSelected: searchStore.vaultFilter == vaultName,
                                    leadingSystemImage: "book.closed",
                                    identifier: "globalSearch.vault.\(vaultName)"
                                ) {
                                    searchStore.vaultFilter = (searchStore.vaultFilter == vaultName) ? nil : vaultName
                                }
                            }
                        }
                    }
                    .padding(.horizontal, 14)
                }
            }
        }
        .padding(.vertical, 9)
        .background(PocketTheme.elevated)
    }

    private func filterChip(
        title: String,
        isSelected: Bool,
        tint: Color = PocketTheme.accent,
        leadingDotColor: Color? = nil,
        leadingSystemImage: String? = nil,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            HapticsManager.shared.trigger(.selection, isLocked: appLock.isLocked)
            action()
        } label: {
            HStack(spacing: 5) {
                if let dot = leadingDotColor {
                    Circle()
                        .fill(dot)
                        .frame(width: 7, height: 7)
                } else if let icon = leadingSystemImage {
                    Image(systemName: icon)
                        .font(.caption2)
                }
                Text(title)
                    .font(.caption.weight(isSelected ? .semibold : .medium))
                    .lineLimit(1)
            }
            .foregroundStyle(isSelected ? tint : PocketTheme.text)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                isSelected ? tint.opacity(0.13) : PocketTheme.background,
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .stroke(
                        isSelected ? tint : PocketTheme.borderStrong,
                        lineWidth: isSelected ? 1.15 : 0.75
                    )
            )
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Results Scroll Area

    private var resultsContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                bannersSection

                if searchStore.trimmedQuery.isEmpty {
                    initialPromptCard
                } else if let err = searchStore.errorMessage, !searchStore.hasAnyResults {
                    errorCard(err)
                } else if searchStore.isSearching && !searchStore.hasAnyResults {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Searching transcripts and notes…")
                            .font(.subheadline)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 42)
                } else if searchStore.hasExecutedSearch && !searchStore.hasAnyResults {
                    emptyResultsCard
                } else {
                    if searchStore.scope.includesTranscripts && !searchStore.transcriptHits.isEmpty {
                        transcriptResultsSection
                    }
                    if searchStore.scope.includesNotes && !searchStore.noteHits.isEmpty {
                        noteResultsSection
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
        }
        .scrollDismissesKeyboard(.interactively)
        .accessibilityIdentifier("globalSearch.resultsScroll")
    }

    @ViewBuilder
    private var bannersSection: some View {
        if let statusNotice = searchStore.transcriptStatus?.compactStatusNotice,
           searchStore.scope.includesTranscripts {
            infoBanner(
                icon: searchStore.transcriptStatus?.state == .degraded ? "exclamationmark.triangle.fill" : "info.circle.fill",
                tint: searchStore.transcriptStatus?.state == .degraded ? PocketTheme.warn : PocketTheme.accent,
                message: statusNotice,
                identifier: "globalSearch.transcriptStatusBanner"
            )
        }

        if let degraded = searchStore.transcriptDegradedReason,
           !degraded.isEmpty,
           searchStore.transcriptStatus?.compactStatusNotice == nil {
            infoBanner(
                icon: "exclamationmark.triangle.fill",
                tint: PocketTheme.warn,
                message: "Chat search degraded to keyword mode: \(degraded)",
                identifier: "globalSearch.transcriptDegradedBanner"
            )
        }

        if let notesDegraded = searchStore.notesDegradedReason, !notesDegraded.isEmpty {
            infoBanner(
                icon: "exclamationmark.triangle.fill",
                tint: PocketTheme.warn,
                message: "Notes search degraded to keyword mode: \(notesDegraded)",
                identifier: "globalSearch.notesDegradedBanner"
            )
        }

        if !searchStore.hostErrorIssues.isEmpty || !searchStore.hostUnsupportedIssues.isEmpty || !searchStore.sourceWarnings.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(searchStore.hostErrorIssues) { issue in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "wifi.exclamationmark")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.warn)
                            .padding(.top, 2)
                        Text("\(issue.hostLabel) (\(issue.source == .transcripts ? "Chats" : "Notes")): \(issue.message)")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
                ForEach(searchStore.hostUnsupportedIssues) { issue in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "info.circle")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                            .padding(.top, 2)
                        Text("\(issue.hostLabel): \(issue.message)")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.textDim)
                    }
                }
                ForEach(Array(searchStore.sourceWarnings.enumerated()), id: \.offset) { _, warning in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle")
                            .font(.caption)
                            .foregroundStyle(PocketTheme.warn)
                            .padding(.top, 2)
                        Text(warning)
                            .font(.caption)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PocketTheme.warn.opacity(0.09), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(PocketTheme.warn.opacity(0.28), lineWidth: 0.75)
            )
            .accessibilityIdentifier("globalSearch.partialWarningBanner")
        }
    }

    private func infoBanner(icon: String, tint: Color, message: String, identifier: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: icon)
                .font(.caption)
                .foregroundStyle(tint)
                .padding(.top, 2)
            Text(message)
                .font(.caption)
                .foregroundStyle(PocketTheme.text)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.09), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Grouped Chat Transcript Results

    private var transcriptResultsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader(
                title: "Chat Transcripts",
                count: searchStore.transcriptHits.count,
                systemImage: "bubble.left.and.bubble.right"
            )
            .accessibilityIdentifier("globalSearch.transcriptsSectionHeader")

            ForEach(searchStore.transcriptHits) { hit in
                transcriptResultRow(hit)
            }
        }
    }

    private func transcriptResultRow(_ hit: NativeGlobalSearchTranscriptHit) -> some View {
        let colorBadge = HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: hit.hostID,
            hostLabel: hit.hostLabel
        )
        let webRoute = hit.fullWebHashRoute()

        return VStack(alignment: .leading, spacing: 7) {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onSelectTranscriptHit(hit)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Image(systemName: agentSystemImage(for: hit))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(hit.isPlannerChat ? PocketTheme.accent : PocketTheme.ok)

                        Text(hit.isPlannerChat ? "Pocket Agent" : (hit.agentDisplayName.isEmpty ? hit.agent : hit.agentDisplayName))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)

                        if hit.isLive {
                            Text("Live")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PocketTheme.ok)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(PocketTheme.ok.opacity(0.12), in: Capsule())
                        }

                        if let badge = colorBadge {
                            HostColorBadgePill(badge: badge, compact: true)
                        } else if let hostLabel = hit.hostLabel, !hostLabel.isEmpty {
                            neutralHostPill(hostLabel)
                        }

                        Spacer(minLength: 4)

                        if let date = hit.effectiveDate {
                            Text(Self.formatRelativeDate(date))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }

                    Text(hit.displayTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    if !hit.snippet.isEmpty {
                        highlightedSnippetText(
                            segments: hit.snippetSegments(query: searchStore.trimmedQuery)
                        )
                        .font(.footnote)
                        .lineLimit(4)
                        .multilineTextAlignment(.leading)
                    }

                    HStack(spacing: 6) {
                        if let workspace = hit.workspaceLabel ?? hit.plannerWorkspaceName, !workspace.isEmpty {
                            Label(workspace, systemImage: hit.isPlannerChat ? "folder" : "terminal")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(1)
                        }
                        if let branch = hit.gitBranch, !branch.isEmpty {
                            Text(branch)
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        if let matchBadge = hit.matchType.badgeLabel {
                            Text(matchBadge)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PocketTheme.accent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                        }
                        if hit.additionalMatches > 0 {
                            Text("+\(hit.additionalMatches) more")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("globalSearch.transcriptRow.\(hit.sourceKey)")

            HStack {
                Text("Turn \(hit.turnIndex + 1)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(PocketTheme.textDim)
                Spacer()
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFullWebView(webRoute, .fullWebView)
                } label: {
                    Label("Full Web View", systemImage: "safari")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("globalSearch.transcriptFullWeb.\(hit.sourceKey)")
            }
        }
        .padding(12)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 0.75)
        )
        .contextMenu {
            Button {
                onSelectTranscriptHit(hit)
            } label: {
                Label("Open in Native Chat", systemImage: "bubble.left.and.bubble.right")
            }
            Button {
                onOpenFullWebView(webRoute, .fullWebView)
            } label: {
                Label("Open in Full Web View", systemImage: "safari")
            }
        }
    }

    // MARK: - Grouped Notes Vault Results

    private var noteResultsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            sectionHeader(
                title: "Notes Vaults",
                count: searchStore.noteHits.count,
                systemImage: "doc.text.magnifyingglass"
            )
            .accessibilityIdentifier("globalSearch.notesSectionHeader")

            ForEach(searchStore.noteHits) { hit in
                noteResultRow(hit)
            }
        }
    }

    private func noteResultRow(_ hit: NativeGlobalSearchNoteHit) -> some View {
        let colorBadge = HostColorTagResolver.resolveBadge(
            for: profile,
            hostID: hit.hostID,
            hostLabel: hit.hostLabel
        )
        let webRoute = hit.fullWebHashRoute()

        return VStack(alignment: .leading, spacing: 7) {
            Button {
                HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                onSelectNoteHit(hit)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Image(systemName: noteSystemImage(for: hit))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PocketTheme.accent)

                        Text(hit.vaultName)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)

                        if let badge = colorBadge {
                            HostColorBadgePill(badge: badge, compact: true)
                        } else if let hostLabel = hit.hostLabel, !hostLabel.isEmpty {
                            neutralHostPill(hostLabel)
                        }

                        Spacer(minLength: 4)

                        if let matchBadge = hit.matchTypeBadgeLabel {
                            Text(matchBadge)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PocketTheme.accent)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(PocketTheme.accent.opacity(0.10), in: Capsule())
                        }
                    }

                    Text(hit.displayTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.text)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    if !hit.snippet.isEmpty {
                        highlightedSnippetText(
                            segments: hit.snippetSegments(query: searchStore.trimmedQuery)
                        )
                        .font(.footnote)
                        .lineLimit(4)
                        .multilineTextAlignment(.leading)
                    }

                    HStack(spacing: 6) {
                        Text(hit.path)
                            .font(.caption2.monospaced())
                            .foregroundStyle(PocketTheme.textDim)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if !hit.location.isEmpty {
                            Text("· \(hit.location)")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                                .lineLimit(1)
                        } else if let ink = hit.inkMatch {
                            Text("· Page \(ink.page)")
                                .font(.caption2)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("globalSearch.noteRow.\(hit.vaultID).\(hit.path)")

            HStack {
                Text(hit.kind.capitalized)
                    .font(.caption2)
                    .foregroundStyle(PocketTheme.textDim)
                Spacer()
                Button {
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    onOpenFullWebView(webRoute, .notes)
                } label: {
                    Label("Full Editor", systemImage: "safari")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PocketTheme.accent)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("globalSearch.noteFullEditor.\(hit.vaultID).\(hit.path)")
            }
        }
        .padding(12)
        .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 0.75)
        )
        .contextMenu {
            Button {
                onSelectNoteHit(hit)
            } label: {
                Label("Open in Native Reader", systemImage: "doc.text")
            }
            Button {
                onOpenFullWebView(webRoute, .notes)
            } label: {
                Label("Open in Full Editor", systemImage: "safari")
            }
        }
    }

    // MARK: - Empty / Initial / Error States

    private var initialPromptCard: some View {
        VStack(spacing: 10) {
            Image(systemName: "magnifyingglass.circle")
                .font(.system(size: 34))
                .foregroundStyle(PocketTheme.accent)
            Text("Search All Transcripts & Notes")
                .font(.headline)
                .foregroundStyle(PocketTheme.text)
            Text("Find any historical Claude, Codex, Gemini, or Pocket Agent turn alongside Notes vault content across your \(profile.kind == .hub ? "Fleet" : "host"). Queries stay strictly in memory.")
                .font(.footnote)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 340)
            if let status = searchStore.transcriptStatus, status.sourceCount > 0 {
                Text("\(status.sourceCount) indexed chats · \(status.chunkCount) turns")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(PocketTheme.textDim)
                    .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 44)
        .padding(.horizontal, 16)
        .accessibilityIdentifier("globalSearch.initialState")
    }

    private var emptyResultsCard: some View {
        VStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .font(.title2)
                .foregroundStyle(PocketTheme.textDim)
            Text("No matches for \"\(searchStore.trimmedQuery)\"")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(PocketTheme.text)
                .multilineTextAlignment(.center)
            if searchStore.currentOptions.hasActiveFilters {
                Button("Clear Filters") {
                    searchStore.resetFilters(profile: profile)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 42)
        .accessibilityIdentifier("globalSearch.emptyState")
    }

    private func errorCard(_ message: String) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.title2)
                .foregroundStyle(PocketTheme.warn)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(PocketTheme.text)
                .multilineTextAlignment(.center)
            Button("Retry") {
                Task { @MainActor in
                    await searchStore.searchImmediately(profile: profile)
                }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 36)
        .accessibilityIdentifier("globalSearch.errorState")
    }

    // MARK: - Helpers

    private func sectionHeader(title: String, count: Int, systemImage: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: systemImage)
                .font(.caption.weight(.semibold))
                .foregroundStyle(PocketTheme.accent)
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(PocketTheme.text)
            Text("\(count)")
                .font(.caption2.weight(.semibold).monospacedDigit())
                .foregroundStyle(PocketTheme.textDim)
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background(PocketTheme.background, in: Capsule())
            Spacer()
        }
        .padding(.horizontal, 2)
    }

    private func neutralHostPill(_ label: String) -> some View {
        Text(label)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(PocketTheme.textDim)
            .lineLimit(1)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(PocketTheme.elevated, in: Capsule())
            .overlay(
                Capsule().stroke(PocketTheme.borderStrong, lineWidth: 0.5)
            )
    }

    private func highlightedSnippetText(segments: [GlobalSearchSnippetSegment]) -> Text {
        segments.reduce(Text("")) { partial, segment in
            if segment.isHighlighted {
                return partial + Text(segment.text)
                    .fontWeight(.semibold)
                    .foregroundColor(PocketTheme.accent)
            } else {
                return partial + Text(segment.text)
                    .foregroundColor(PocketTheme.textDim)
            }
        }
    }

    private func agentSystemImage(for hit: NativeGlobalSearchTranscriptHit) -> String {
        if hit.isPlannerChat {
            return "sparkles"
        }
        return "chevron.left.forwardslash.chevron.right"
    }

    private func noteSystemImage(for hit: NativeGlobalSearchNoteHit) -> String {
        switch hit.kind.lowercased() {
        case "ink": return "scribble.variable"
        case "pdf": return "doc.richtext"
        default: return "doc.text"
        }
    }

    @MainActor
    private static let relativeFormatter: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .abbreviated
        return f
    }()

    @MainActor
    private static func formatRelativeDate(_ date: Date) -> String {
        relativeFormatter.localizedString(for: date, relativeTo: Date())
    }
}
#endif
