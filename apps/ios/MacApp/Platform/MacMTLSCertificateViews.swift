#if os(macOS)
import AppKit
import PocketAgentCore
import SwiftUI
import UniformTypeIdentifiers

/// Reusable mTLS `.p12`/`.pfx` client certificate import/revoke control for macOS
/// onboarding and server-edit sheets (PA-417).
///
/// Security invariants:
/// - Reads `.p12`/`.pfx` via `NSOpenPanel` strictly bounded to `ClientIdentityStore.maxPKCS12Bytes`.
/// - Passphrase is copied into a mutable UTF-8 byte buffer, cleared from SwiftUI state,
///   and zeroed immediately via `MTLSPassphraseZeroizer.zeroize` in `defer`.
/// - Raw `.p12`/`.pfx` bytes are zeroed with `resetBytes` immediately after import/cancel.
/// - Identities are stored strictly in the device-only macOS Keychain via `ClientIdentityStore.shared`
///   and never exported or synced to iCloud.
public struct MacMTLSCertificateSection: View {
    public let profileID: UUID
    public let serverURLString: String
    public let isLocked: Bool
    @Binding public var importedMetadata: MTLSClientIdentityMetadata?
    public var onDidImport: (() -> Void)?

    @State private var pendingData: Data?
    @State private var pendingFileName: String = ""
    @State private var passphrase: String = ""
    @State private var showPassphraseSheet = false
    @State private var errorMessage: String?

    public init(
        profileID: UUID,
        serverURLString: String,
        isLocked: Bool,
        importedMetadata: Binding<MTLSClientIdentityMetadata?>,
        onDidImport: (() -> Void)? = nil
    ) {
        self.profileID = profileID
        self.serverURLString = serverURLString
        self.isLocked = isLocked
        self._importedMetadata = importedMetadata
        self.onDidImport = onDidImport
    }

    private var liveOrigin: Origin? {
        guard let normalized = try? ServerURLNormalizer.normalize(serverURLString) else { return nil }
        return Origin(urlString: normalized)
    }

    private var isHTTPS: Bool {
        liveOrigin?.scheme == "https"
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label("mTLS Client Certificate (.p12 / .pfx)", systemImage: "key.fill")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                if importedMetadata != nil {
                    Text("Installed")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.green)
                }
            }

            if let metadata = importedMetadata {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(metadata.commonName)
                            .font(.caption.weight(.medium))
                            .lineLimit(1)
                        Text("SHA-256: \(metadata.sha256FingerprintPrefix)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                        Text("Bound to \(metadata.originSerialized)")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Replace…") {
                        pickPKCS12File()
                    }
                    .controlSize(.small)
                    .disabled(isLocked || !isHTTPS)

                    Button("Revoke", role: .destructive) {
                        ClientIdentityStore.shared.removeIdentity(forProfileID: profileID)
                        importedMetadata = nil
                        errorMessage = nil
                    }
                    .controlSize(.small)
                    .disabled(isLocked)
                }
                .padding(8)
                .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 8))
            } else {
                HStack(spacing: 8) {
                    Button("Import .p12 / .pfx…") {
                        pickPKCS12File()
                    }
                    .controlSize(.small)
                    .disabled(isLocked || !isHTTPS)

                    Text(isHTTPS ? "Optional. Stored strictly in this Mac's Keychain." : "Requires an https:// server URL.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(.caption2)
                    .foregroundStyle(.red)
            }
        }
        .sheet(isPresented: $showPassphraseSheet) {
            passphraseSheet
        }
        .onChange(of: isLocked) { _, locked in
            if locked {
                clearPendingData()
                showPassphraseSheet = false
            }
        }
        .onDisappear {
            clearPendingData()
        }
    }

    private var passphraseSheet: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("Unlock PKCS#12 Identity", systemImage: "key.fill")
                .font(.headline)

            Text(pendingFileName.isEmpty ? "Certificate (.p12)" : pendingFileName)
                .font(.subheadline.weight(.medium))

            SecureField("Certificate passphrase (leave blank if none)", text: $passphrase)
                .textFieldStyle(.roundedBorder)
                .onSubmit {
                    commitImport()
                }

            Text("The passphrase is used only in memory to unlock the archive and is zeroed immediately after import. The private key stays strictly in this Mac's Keychain and is never synced or exported.")
                .font(.caption)
                .foregroundStyle(.secondary)

            if let errorMessage {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            HStack {
                Button("Cancel") {
                    clearPendingData()
                    errorMessage = nil
                    showPassphraseSheet = false
                }
                .keyboardShortcut(.escape, modifiers: [])

                Spacer()

                Button("Import") {
                    commitImport()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(18)
        .frame(width: 400)
    }

    private func pickPKCS12File() {
        guard !isLocked else { return }
        guard isHTTPS else {
            errorMessage = MTLSImportError.httpsRequired.errorDescription
            return
        }
        errorMessage = nil

        let panel = NSOpenPanel()
        panel.title = "Select Client Certificate (.p12 or .pfx)"
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        var types: [UTType] = [.pkcs12]
        if let p12 = UTType(filenameExtension: "p12"), !types.contains(p12) {
            types.append(p12)
        }
        if let pfx = UTType(filenameExtension: "pfx"), !types.contains(pfx) {
            types.append(pfx)
        }
        panel.allowedContentTypes = types

        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
            if let size = (attrs[.size] as? NSNumber)?.intValue,
               size > ClientIdentityStore.maxPKCS12Bytes {
                errorMessage = MTLSImportError.fileTooLarge(maxBytes: ClientIdentityStore.maxPKCS12Bytes).errorDescription
                return
            }
            let data = try Data(contentsOf: url, options: [.mappedIfSafe])
            guard !data.isEmpty else {
                errorMessage = MTLSImportError.emptyData.errorDescription
                return
            }
            guard data.count <= ClientIdentityStore.maxPKCS12Bytes else {
                errorMessage = MTLSImportError.fileTooLarge(maxBytes: ClientIdentityStore.maxPKCS12Bytes).errorDescription
                return
            }
            clearPendingData()
            pendingData = data
            pendingFileName = url.lastPathComponent
            passphrase = ""
            showPassphraseSheet = true
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func commitImport() {
        guard !isLocked else {
            clearPendingData()
            showPassphraseSheet = false
            return
        }
        guard let origin = liveOrigin, origin.scheme == "https" else {
            errorMessage = MTLSImportError.httpsRequired.errorDescription
            return
        }
        guard let data = pendingData, !data.isEmpty else {
            errorMessage = MTLSImportError.emptyData.errorDescription
            return
        }

        var passphraseBytes = Array(passphrase.utf8)
        passphrase = ""
        defer { MTLSPassphraseZeroizer.zeroize(&passphraseBytes) }

        do {
            let metadata = try ClientIdentityStore.shared.importPKCS12(
                data: data,
                passphraseBytes: &passphraseBytes,
                forProfileID: profileID,
                origin: origin
            )
            importedMetadata = metadata
            errorMessage = nil
            clearPendingData()
            showPassphraseSheet = false
            onDidImport?()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func clearPendingData() {
        passphrase = ""
        if var data = pendingData, !data.isEmpty {
            data.resetBytes(in: 0..<data.count)
        }
        pendingData = nil
        pendingFileName = ""
    }
}

/// Sheet for editing an existing `ServerProfile` (name, URL, safety color tag, and mTLS certificate).
///
/// Origin edits run through `MacAppState.updateServer(...)` which enforces
/// `ServerLifecycleCleanupPolicy` (revoking old-origin mTLS certs and mirrored cookies,
/// detaching unsent captures rather than silently deleting them).
public struct MacServerEditSheet: View {
    @ObservedObject public var appState: MacAppState
    public let profile: ServerProfile
    public let onDismiss: () -> Void

    @State private var name: String
    @State private var urlString: String
    @State private var colorTag: HostColorTag?
    @State private var importedMetadata: MTLSClientIdentityMetadata?
    @State private var errorMessage: String?

    public init(
        appState: MacAppState,
        profile: ServerProfile,
        onDismiss: @escaping () -> Void
    ) {
        self.appState = appState
        self.profile = profile
        self.onDismiss = onDismiss
        _name = State(initialValue: profile.name)
        _urlString = State(initialValue: profile.urlString)
        _colorTag = State(initialValue: profile.colorTag)
        _importedMetadata = State(initialValue: ClientIdentityStore.shared.metadata(forProfileID: profile.id))
    }

    private var originChangedWarning: Bool {
        guard let prev = profile.origin,
              let normalized = try? ServerURLNormalizer.normalize(urlString),
              let next = Origin(urlString: normalized) else {
            return false
        }
        return prev != next
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Edit Server")
                    .font(.headline)
                Spacer()
                Button("Cancel", action: onDismiss)
                    .keyboardShortcut(.escape, modifiers: [])
            }

            VStack(alignment: .leading, spacing: 8) {
                Text("Server URL")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                TextField("https://hub.example.com", text: $urlString)
                    .textFieldStyle(.roundedBorder)

                Text("Display Name")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                TextField("Display name", text: $name)
                    .textFieldStyle(.roundedBorder)
            }

            if originChangedWarning {
                Label(
                    "Changing the scheme, host, or port revokes the previous origin's mTLS certificate and mirrored session cookie, and detaches unsent offline captures so they never flush to the wrong server.",
                    systemImage: "exclamationmark.triangle.fill"
                )
                .font(.caption)
                .foregroundStyle(.orange)
            }

            MacHostColorTagPicker(selection: $colorTag)

            Divider()

            MacMTLSCertificateSection(
                profileID: profile.id,
                serverURLString: urlString,
                isLocked: appState.isLocked,
                importedMetadata: $importedMetadata
            )

            if profile.kind == .hub && profile.id == appState.serverStore.activeProfileID && !appState.hubHosts.isEmpty {
                Divider()
                VStack(alignment: .leading, spacing: 6) {
                    Text("Hub Host Color Badges")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    ForEach(appState.hubHosts) { host in
                        HStack {
                            Text(host.label)
                                .font(.caption)
                            Spacer()
                            Picker(host.label, selection: Binding<HostColorTag?>(
                                get: { appState.serverStore.profile(id: profile.id)?.hostColorTags[host.id] },
                                set: { tag in
                                    appState.serverStore.setHostColorTag(tag, forHostID: host.id, onServerID: profile.id)
                                }
                            )) {
                                Text("Inherit Server").tag(HostColorTag?.none)
                                ForEach(HostColorTag.allCases) { tag in
                                    Text(tag.displayName).tag(Optional(tag))
                                }
                            }
                            .labelsHidden()
                            .frame(width: 140)
                        }
                    }
                }
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(.red)
            }

            HStack {
                Spacer()
                Button("Save") {
                    save()
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
                .disabled(urlString.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || appState.isLocked)
            }
        }
        .padding(18)
        .frame(width: 480)
        .onChange(of: appState.isLocked) { _, locked in
            if locked { onDismiss() }
        }
    }

    private func save() {
        errorMessage = nil
        do {
            try appState.updateServer(
                id: profile.id,
                name: name,
                urlString: urlString,
                colorTag: colorTag
            )
            onDismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
#endif
