#if os(macOS)
import PocketAgentCore
import SwiftUI

/// Native macOS `Settings` window (`⌘,`) for Launch at Login (`SMAppService.mainApp`),
/// opt-in global Carbon shortcuts (`⌥Space`, `⌥⌘K`), server management, and cache controls.
public struct MacPreferencesView: View {
    @ObservedObject var appState: MacAppState

    public init(appState: MacAppState) {
        self.appState = appState
    }

    public var body: some View {
        TabView {
            MacGeneralPreferencesTab(appState: appState)
                .tabItem {
                    Label("General", systemImage: "gearshape")
                }

            MacShortcutsPreferencesTab(appState: appState)
                .tabItem {
                    Label("Shortcuts", systemImage: "keyboard")
                }

            MacServersPreferencesTab(appState: appState)
                .tabItem {
                    Label("Servers", systemImage: "server.rack")
                }

            MacFleetAdminView(appState: appState)
                .tabItem {
                    Label("Fleet Admin", systemImage: "wrench.and.screwdriver")
                }
        }
        .frame(width: 560, height: 420)
        .padding(12)
    }
}

private struct MacGeneralPreferencesTab: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject private var loginItem: MacLoginItemManager
    @State private var cacheNotice: String?

    init(appState: MacAppState) {
        self.appState = appState
        self._loginItem = ObservedObject(wrappedValue: appState.loginItemManager)
    }

    var body: some View {
        Form {
            Section("Startup") {
                Toggle(
                    "Launch PocketAgent at Login",
                    isOn: Binding(
                        get: { loginItem.isEnabled },
                        set: { loginItem.setEnabled($0) }
                    )
                )
                if loginItem.requiresApproval {
                    Text("Approval required in System Settings → General → Login Items.")
                        .font(.caption)
                        .foregroundStyle(.orange)
                }
                if let err = loginItem.lastError {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }

            Section("Cache & Offline Queue") {
                HStack {
                    Button("Clear Web Cache") {
                        Task { @MainActor in
                            await appState.clearWebCachePreservingCookies()
                            cacheNotice = "Cleared cached web assets (login cookies preserved)."
                        }
                    }
                    if appState.pendingCaptureCount > 0 {
                        Button("Sync \(appState.pendingCaptureCount) Queued Captures") {
                            Task { @MainActor in
                                await appState.flushOfflineCaptures()
                            }
                        }
                    }
                }
                if let cacheNotice {
                    Text(cacheNotice)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            Section("Companion Info") {
                Text("PocketAgentMac is a standalone native companion app and does not overlap with helpers/macos-desktop (the headless MCP stdio desktop-control helper).")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .onAppear {
            loginItem.refreshStatus()
        }
    }
}

private struct MacShortcutsPreferencesTab: View {
    @ObservedObject var appState: MacAppState
    @State private var quickCaptureInput = ""
    @State private var commandPaletteInput = ""
    @State private var statusMessage: String?

    var body: some View {
        Form {
            Section {
                Toggle(
                    "Enable Global Shortcuts",
                    isOn: Binding(
                        get: { appState.hotkeyConfiguration.isEnabled },
                        set: { enabled in
                            _ = appState.updateHotkeyEnabled(enabled)
                            statusMessage = enabled ? "Global shortcuts registered." : "Global shortcuts disabled."
                        }
                    )
                )
                Text("Registered via Carbon RegisterEventHotKey — requires zero Accessibility permissions.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            Section("Bindings") {
                HStack {
                    Text("Quick Capture")
                        .frame(width: 130, alignment: .leading)
                    TextField("⌥Space", text: $quickCaptureInput)
                        .textFieldStyle(.roundedBorder)
                    Button("Apply") {
                        if appState.updateHotkeyShortcut(rawInput: quickCaptureInput, for: .quickCapture) {
                            quickCaptureInput = appState.hotkeyConfiguration.quickCapture.displayString
                            statusMessage = "Updated Quick Capture shortcut to \(quickCaptureInput)."
                        }
                    }
                }

                HStack {
                    Text("Command Palette")
                        .frame(width: 130, alignment: .leading)
                    TextField("⌥⌘K", text: $commandPaletteInput)
                        .textFieldStyle(.roundedBorder)
                    Button("Apply") {
                        if appState.updateHotkeyShortcut(rawInput: commandPaletteInput, for: .commandPalette) {
                            commandPaletteInput = appState.hotkeyConfiguration.commandPalette.displayString
                            statusMessage = "Updated Command Palette shortcut to \(commandPaletteInput)."
                        }
                    }
                }

                HStack {
                    Text("Examples: ⌥Space, ⌥⌘K, Ctrl+Shift+P. Reserved macOS system shortcuts (⌘Space, ⌘Tab, ⌘Q) are blocked.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Reset Defaults") {
                        appState.resetHotkeysToDefaults()
                        syncInputs()
                        statusMessage = "Restored default shortcuts (⌥Space, ⌥⌘K)."
                    }
                }
            }

            if let err = appState.hotkeyErrorMessage {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(.red)
            } else if let statusMessage {
                Text(statusMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .onAppear {
            syncInputs()
        }
    }

    private func syncInputs() {
        quickCaptureInput = appState.hotkeyConfiguration.quickCapture.displayString
        commandPaletteInput = appState.hotkeyConfiguration.commandPalette.displayString
    }
}

private struct MacServersPreferencesTab: View {
    @ObservedObject var appState: MacAppState
    @State private var newURL = ""
    @State private var newName = ""
    @State private var errorMessage: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            List {
                ForEach(appState.serverStore.profiles) { profile in
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(profile.name)
                                .font(.body.weight(.medium))
                            Text("\(profile.urlString) · \(profile.kind.displayName)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if profile.id == appState.serverStore.activeProfileID {
                            Text("Active")
                                .font(.caption)
                                .foregroundStyle(Color.accentColor)
                        } else {
                            Button("Use") {
                                appState.selectServer(id: profile.id)
                            }
                            .controlSize(.small)
                        }
                        Button(role: .destructive) {
                            appState.deleteServer(id: profile.id)
                        } label: {
                            Image(systemName: "trash")
                        }
                        .buttonStyle(.borderless)
                    }
                }
            }

            HStack(spacing: 8) {
                TextField("https://hub.example.com", text: $newURL)
                    .textFieldStyle(.roundedBorder)
                TextField("Display name", text: $newName)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 130)
                Button("Add") {
                    errorMessage = nil
                    do {
                        _ = try appState.serverStore.add(name: newName, urlString: newURL, select: true)
                        newURL = ""
                        newName = ""
                    } catch {
                        errorMessage = error.localizedDescription
                    }
                }
                .disabled(newURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
        .padding(8)
    }
}
#endif
