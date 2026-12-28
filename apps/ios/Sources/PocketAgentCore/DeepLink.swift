import Foundation

/// High-level actions exposed via `pocketagent://` URLs and iOS `AppIntents`.
public enum QuickAction: String, Codable, Equatable, Hashable, Sendable, CaseIterable {
    case openAgents = "agents"
    case quickCapture = "quick-capture"
    case nativeCapture = "native-capture"
    case openInkNotebook = "ink"
    case voiceAssist = "voice"
    case voiceMode = "voice-mode"
    case openDailyNote = "daily-note"
    case openInbox = "inbox"
    case scanDocument = "scan-document"
    case meetingRecorder = "meeting-recorder"
}

/// Optional follow-up UI action dispatched alongside a `pocketagent:navigate` event.
public enum DeepLinkAction: String, Codable, Equatable, Hashable, Sendable {
    case quickCapture = "quick-capture"
    case nativeCapture = "native-capture"
    case voiceAssist = "voice"
    case voiceMode = "voice-mode"
    case openDailyNote = "daily-note"
    case openInbox = "inbox"
    case scanDocument = "scan-document"
    case meetingRecorder = "meeting-recorder"
    /// Navigates to the pending approval so the operator reviews and acts in the UI.
    /// Never auto-approves or auto-denies without in-app confirmation.
    case approvalOpen = "approval-open"
    case approvalReviewAllow = "approval-review-allow"
    case approvalReviewDeny = "approval-review-deny"
}

/// Parsed representation of `pocketagent://` custom URL scheme links.
///
/// Deep links never auto-connect to an untrusted URL without user confirmation;
/// `.prefillServer` and `.pairServer` open onboarding with the normalized URL
/// ready for `/health` probe and explicit user review.
public enum PocketAgentDeepLink: Equatable, Sendable {
    case prefillServer(urlString: String, name: String?)
    case pairServer(QRPairingPayload)
    case handoffRoute(RouteHandoffQRPayload)
    case openSwitcher
    case openRoute(rawRoute: String, hostID: String?)
    case quickAction(QuickAction, hostID: String?)
    case openDiffViewer(DiffViewerOpenRequest)

    public static func parse(_ url: URL) -> PocketAgentDeepLink? {
        guard url.scheme?.lowercased() == "pocketagent" else { return nil }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        let queryItems = components.queryItems ?? []

        let hostParam = trimmedQueryValue("host", in: queryItems)

        switch host {
        case "switch", "servers":
            return .openSwitcher
        case "agents", "approvals":
            return .quickAction(.openAgents, hostID: hostParam)
        case "quick-capture", "capture":
            return .quickAction(.quickCapture, hostID: hostParam)
        case "native-capture", "nativecapture":
            return .quickAction(.nativeCapture, hostID: hostParam)
        case "ink", "notebook":
            return .quickAction(.openInkNotebook, hostID: hostParam)
        case "voice", "voice-assist":
            return .quickAction(.voiceAssist, hostID: hostParam)
        case "voice-mode", "voicemode":
            return .quickAction(.voiceMode, hostID: hostParam)
        case "daily-note", "daily":
            return .quickAction(.openDailyNote, hostID: hostParam)
        case "inbox", "attention", "attention-inbox":
            return .quickAction(.openInbox, hostID: hostParam)
        case "scan-document", "scandocument", "scan":
            return .quickAction(.scanDocument, hostID: hostParam)
        case "meeting-recorder", "meetingrecorder", "record-meeting", "meeting":
            return .quickAction(.meetingRecorder, hostID: hostParam)
        case "diff", "diff-viewer":
            return parseDiffViewer(queryItems: queryItems, hostID: hostParam)
        case "note", "notes":
            return parseNote(components: components, queryItems: queryItems, hostID: hostParam)
        case "browser", "browsers":
            return parseBrowser(components: components, queryItems: queryItems, hostID: hostParam)
        case "pair":
            guard case .success(let payload) = QRPairingParser.parse(url) else {
                return nil
            }
            return .pairServer(payload)
        case "handoff":
            guard case .success(let payload) = RouteHandoffQRParser.parse(url) else {
                return nil
            }
            return .handoffRoute(payload)
        case "connect", "add":
            return parsePrefill(queryItems: queryItems)
        case "open":
            if let rawRoute = trimmedQueryValue("route", in: queryItems) {
                if let shorthand = parseQuickActionShorthand(rawRoute) {
                    return .quickAction(shorthand, hostID: hostParam)
                }
                return .openRoute(rawRoute: rawRoute, hostID: hostParam)
            }
            if let prefill = parsePrefill(queryItems: queryItems) {
                return prefill
            }
            return .openSwitcher
        default:
            return nil
        }
    }

    private static func parsePrefill(queryItems: [URLQueryItem]) -> PocketAgentDeepLink? {
        guard let rawURL = trimmedQueryValue("url", in: queryItems),
              let normalized = try? ServerURLNormalizer.normalize(rawURL) else {
            return nil
        }
        let name = trimmedQueryValue("name", in: queryItems)
        return .prefillServer(urlString: normalized, name: name)
    }

    private static func parseDiffViewer(
        queryItems: [URLQueryItem],
        hostID: String?
    ) -> PocketAgentDeepLink? {
        let rawSession = trimmedQueryValue("session", in: queryItems)
            ?? trimmedQueryValue("sessionId", in: queryItems)
        guard let sessionID = rawSession,
              NativeChromeValidator.isValidOpaqueID(sessionID) else {
            return nil
        }
        var safeHost: String?
        if let hostID {
            guard NativeChromeValidator.isValidOpaqueID(hostID) else { return nil }
            safeHost = hostID
        }
        var safePath: String?
        if let rawPath = trimmedQueryValue("path", in: queryItems) {
            guard let validated = try? DiffViewerRequestValidator.validateOptionalRelativePath(rawPath) else {
                return nil
            }
            safePath = validated
        }
        let kind: DiffViewerTargetKind
        if let rawKind = trimmedQueryValue("kind", in: queryItems) {
            guard let parsed = DiffViewerTargetKind(rawValue: rawKind.lowercased()) else { return nil }
            kind = parsed
        } else {
            kind = .session
        }
        let initialTab: DiffViewerTab
        if let rawTab = trimmedQueryValue("tab", in: queryItems) {
            guard let parsed = DiffViewerTab(rawValue: rawTab.lowercased()) else { return nil }
            initialTab = parsed
        } else {
            initialTab = kind == .plannerChat ? .artifacts : .diff
        }
        var transport: DiffViewerSessionTransport?
        if let rawTransport = trimmedQueryValue("transport", in: queryItems) {
            guard let parsed = DiffViewerSessionTransport(rawValue: rawTransport.lowercased()) else {
                return nil
            }
            transport = parsed
        }
        return .openDiffViewer(DiffViewerOpenRequest(
            sessionId: sessionID,
            hostId: safeHost,
            initialPath: safePath,
            kind: kind,
            initialTab: initialTab,
            transport: transport
        ))
    }

    private static func parseNote(
        components: URLComponents,
        queryItems: [URLQueryItem],
        hostID: String?
    ) -> PocketAgentDeepLink? {
        var safeHost: String?
        if let hostID {
            guard NativeChromeValidator.isValidOpaqueID(hostID) else { return nil }
            safeHost = hostID
        }

        let rawPathSegments = components.path
            .split(separator: "/", omittingEmptySubsequences: true)
            .map(String.init)

        let rawVault = trimmedQueryValue("vault", in: queryItems)
            ?? trimmedQueryValue("vaultId", in: queryItems)
            ?? rawPathSegments.first
        guard let vaultID = rawVault?.trimmingCharacters(in: .whitespacesAndNewlines),
              OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else {
            return nil
        }

        let queryPath = trimmedQueryValue("path", in: queryItems)
        let trailingPath: String?
        if let queryPath {
            trailingPath = queryPath
        } else if trimmedQueryValue("vault", in: queryItems) == nil
                    && trimmedQueryValue("vaultId", in: queryItems) == nil
                    && rawPathSegments.count > 1 {
            trailingPath = rawPathSegments.dropFirst().joined(separator: "/")
        } else {
            trailingPath = nil
        }

        if let trailingPath {
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(trailingPath) else {
                return nil
            }
            let route = FastPathRouteBuilder.notesDocumentHash(
                vaultID: vaultID,
                notePath: cleanPath,
                hostID: nil
            )
            return .openRoute(rawRoute: route, hostID: safeHost)
        }

        let route = FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: nil)
        return .openRoute(rawRoute: route, hostID: safeHost)
    }

    private static func parseBrowser(
        components: URLComponents,
        queryItems: [URLQueryItem],
        hostID: String?
    ) -> PocketAgentDeepLink? {
        var safeHost: String?
        if let hostID {
            guard NativeChromeValidator.isValidOpaqueID(hostID) else { return nil }
            safeHost = hostID
        }

        let rawPathSegments = components.path
            .split(separator: "/", omittingEmptySubsequences: true)
            .map(String.init)
        if rawPathSegments.count > 1 {
            return nil
        }

        let rawBrowserID = trimmedQueryValue("id", in: queryItems)
            ?? trimmedQueryValue("browser", in: queryItems)
            ?? trimmedQueryValue("browserId", in: queryItems)
            ?? rawPathSegments.first

        guard let rawBrowserID else {
            return .openRoute(rawRoute: "#/browsers", hostID: safeHost)
        }
        guard NativeBrowserIDValidator.isValid(rawBrowserID) else {
            return nil
        }

        var route = FastPathRouteBuilder.browserHash(browserID: rawBrowserID, hostID: nil)
        if let rawHelpID = trimmedQueryValue("help", in: queryItems)
            ?? trimmedQueryValue("helpId", in: queryItems) {
            guard NativeChromeValidator.isValidOpaqueID(rawHelpID) else { return nil }
            route += "?help=\(AttentionInboxRequestBuilder.encodeQueryValue(rawHelpID))"
        }
        return .openRoute(rawRoute: route, hostID: safeHost)
    }

    private static func parseQuickActionShorthand(_ raw: String) -> QuickAction? {
        switch raw.lowercased() {
        case "agents", "approvals":
            return .openAgents
        case "quick-capture", "quickcapture", "capture":
            return .quickCapture
        case "native-capture", "nativecapture":
            return .nativeCapture
        case "ink", "ink-notebook", "notebook":
            return .openInkNotebook
        case "voice", "voice-assist":
            return .voiceAssist
        case "voice-mode", "voicemode":
            return .voiceMode
        case "daily-note", "daily":
            return .openDailyNote
        case "inbox", "attention", "attention-inbox":
            return .openInbox
        case "scan-document", "scandocument", "scan":
            return .scanDocument
        case "meeting-recorder", "meetingrecorder", "record-meeting", "meeting":
            return .meetingRecorder
        default:
            return nil
        }
    }

    private static func trimmedQueryValue(_ name: String, in items: [URLQueryItem]) -> String? {
        guard let raw = items.first(where: { $0.name == name })?.value else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }
}
