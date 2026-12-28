#if os(macOS)
import Foundation
import PocketAgentCore
import SwiftUI

/// Native macOS 14+ Unified Global Search sheet for `PocketAgentMac` (`PA-399`).
///
/// Reuses Foundation-only `NativeGlobalSearchClient` and `NativeGlobalSearchStore`
/// from `PocketAgentCoreMac` with 200 ms debounce, parallel Transcripts + Notes
/// search, structured filter chips, partial-host failure resilience, and strictly
/// memory-only query/snippet storage wiped immediately on dismiss or server switch.
public struct MacGlobalSearchView: View {
    @ObservedObject var appState: MacAppState
    @StateObject private var store: NativeGlobalSearchStore
    let onOpenRoute: (String) -> Void
    let onDismiss: () -> Void

    @FocusState private var isSearchFocused: Bool

    public init(
        appState: MacAppState,
        onOpenRoute: @escaping (String) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.onOpenRoute = onOpenRoute
        self.onDismiss = onDismiss
        let cookieProvider = appState.cookieProvider
        _store = StateObject(
            wrappedValue: NativeGlobalSearchStore(
                service: NativeGlobalSearchClient(cookieProvider: cookieProvider)
            )
        )
    }

    private var profile: ServerProfile? {
        appState.serverStore.activeProfile
    }

    public var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(.secondary)
                TextField("Search Fleet transcripts & Notes vaults…", text: $store.query)
                    .textFieldStyle(.plain)
                    .font(.title3)
                    .focused($isSearchFocused)
                    .onSubmit {
                        Task { @MainActor in
                            await store.searchImmediately(profile: profile)
                        }
                    }
                if store.isSearching {
                    ProgressView().controlSize(.small)
                }
                if !store.query.isEmpty {
                    Button {
                        store.query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                }
                Button("Done") {
                    store.clearAll()
                    onDismiss()
                }
                .keyboardShortcut(.escape, modifiers: [])
            }
            .padding(12)

            Divider()

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    Picker("Scope", selection: $store.scope) {
                        ForEach(NativeGlobalSearchScope.allCases) { scope in
                            Text(scope.title).tag(scope)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 200)

                    if profile?.kind == .hub && !appState.hubHosts.isEmpty {
                        Picker("Host", selection: $store.selectedHostID) {
                            Text("All Hosts").tag(String?.none)
                            ForEach(appState.hubHosts) { host in
                                Text(host.label).tag(Optional(host.id))
                            }
                        }
                        .frame(maxWidth: 160)
                    }

                    if store.scope.includesTranscripts {
                        Picker("Agent", selection: $store.agentFilter) {
                            ForEach(NativeGlobalSearchAgentFilter.allCases) { agent in
                                Text(agent.title).tag(agent)
                            }
                        }
                        .frame(maxWidth: 140)

                        Picker("Window", selection: $store.dateWindow) {
                            ForEach(NativeGlobalSearchDateWindow.allCases) { window in
                                Text(window.title).tag(window)
                            }
                        }
                        .frame(maxWidth: 120)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }

            Divider()

            if !store.hostIssues.isEmpty || !store.sourceWarnings.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(store.hostIssues) { issue in
                        Label("\(issue.hostLabel): \(issue.message)", systemImage: issue.kind == .error ? "wifi.exclamationmark" : "info.circle")
                            .font(.caption)
                            .foregroundStyle(issue.kind == .error ? Color.orange : Color.secondary)
                    }
                    ForEach(Array(store.sourceWarnings.enumerated()), id: \.offset) { _, warn in
                        Label(warn, systemImage: "exclamationmark.triangle")
                            .font(.caption)
                            .foregroundStyle(.orange)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.orange.opacity(0.08))
            }

            List {
                if store.scope.includesTranscripts && !store.transcriptHits.isEmpty {
                    Section("Chat Transcripts (\(store.transcriptHits.count))") {
                        ForEach(store.transcriptHits) { hit in
                            Button {
                                let route = hit.fullWebHashRoute()
                                store.clearAll()
                                onDismiss()
                                onOpenRoute(route)
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(hit.displayTitle)
                                            .font(.headline)
                                            .lineLimit(1)
                                        Spacer()
                                        if let hostLabel = hit.hostLabel, !hostLabel.isEmpty {
                                            Text(hostLabel)
                                                .font(.caption2)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background(Color.secondary.opacity(0.15), in: Capsule())
                                        }
                                        Text(hit.isPlannerChat ? "Pocket Agent" : hit.agentDisplayName)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                    if !hit.snippet.isEmpty {
                                        Text(GlobalSearchSnippetParser.plainText(hit.snippet))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if store.scope.includesNotes && !store.noteHits.isEmpty {
                    Section("Notes Vaults (\(store.noteHits.count))") {
                        ForEach(store.noteHits) { hit in
                            Button {
                                let route = hit.fullWebHashRoute()
                                store.clearAll()
                                onDismiss()
                                onOpenRoute(route)
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(hit.displayTitle)
                                            .font(.headline)
                                            .lineLimit(1)
                                        Spacer()
                                        Text(hit.vaultName)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                    if !hit.snippet.isEmpty {
                                        Text(GlobalSearchSnippetParser.plainText(hit.snippet))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                    Text(hit.path)
                                        .font(.caption2.monospaced())
                                        .foregroundStyle(.tertiary)
                                        .lineLimit(1)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if store.hasExecutedSearch && !store.hasAnyResults && !store.isSearching {
                    Text(store.errorMessage ?? "No matches found.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .padding(.vertical, 24)
                }
            }
        }
        .frame(width: 640, height: 500)
        .onAppear {
            store.setLocked(appState.isLocked)
            guard !appState.isLocked,
                  AppLockPolicy.allowsGlobalSearchPresentation(isLocked: appState.isLocked) else {
                store.clearAll()
                onDismiss()
                return
            }
            isSearchFocused = true
            Task { @MainActor in
                await store.refreshTranscriptStatus(profile: profile, hostID: store.selectedHostID)
            }
        }
        .onChange(of: store.query) { _, _ in
            store.scheduleSearch(profile: profile)
        }
        .onChange(of: store.scope) { _, _ in
            if !store.trimmedQuery.isEmpty {
                Task { @MainActor in await store.searchImmediately(profile: profile) }
            }
        }
        .onChange(of: store.selectedHostID) { _, newHostID in
            if !store.trimmedQuery.isEmpty {
                Task { @MainActor in await store.searchImmediately(profile: profile) }
            }
            Task { @MainActor in
                await store.refreshTranscriptStatus(profile: profile, hostID: newHostID)
            }
        }
        .onChange(of: store.agentFilter) { _, _ in
            if !store.trimmedQuery.isEmpty {
                Task { @MainActor in await store.searchImmediately(profile: profile) }
            }
        }
        .onChange(of: store.dateWindow) { _, _ in
            if !store.trimmedQuery.isEmpty {
                Task { @MainActor in await store.searchImmediately(profile: profile) }
            }
        }
        .onChange(of: profile?.id) { _, _ in
            store.handleServerSwitched()
            onDismiss()
        }
        .onChange(of: appState.authLogoutSequence) { _, _ in
            store.setAuthenticated(false)
            onDismiss()
        }
        .onChange(of: appState.memoryWipeSequence) { _, _ in
            store.clearAll()
            onDismiss()
        }
        .onChange(of: appState.isLocked) { _, locked in
            store.setLocked(locked)
            if locked {
                store.clearAll()
                onDismiss()
            }
        }
        .onChange(of: appState.isAuthenticated) { _, authenticated in
            if !authenticated {
                store.setAuthenticated(false)
                onDismiss()
            }
        }
        .onDisappear {
            store.clearAll()
        }
    }
}
#endif
