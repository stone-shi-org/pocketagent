#if os(macOS)
import Combine
import Foundation
import PocketAgentCore
import SwiftUI

/// Thin macOS adapter hosting the shared `MacNativeChatView` inside `PocketAgentMac`.
///
/// Wires `MacAppState` (lock/wipe/logout sequences + `SessionCookieProvider`),
/// `MacSpeechDictationController`, `MacDropHostingView`, and `MacQuickLookPresenter`
/// so `Sources/PocketAgentUI/SharedChat` remains 100% free of `MacApp`-only symbols
/// while preserving identical macOS behavior (PA-444 Step 1).
struct MacAppNativeChatHostView: View {
    @ObservedObject var appState: MacAppState
    @ObservedObject var chatStore: NativeChatStore
    @ObservedObject var usageStore: NativeUsageStore

    @StateObject private var dictation = MacSpeechDictationController()
    @StateObject private var dictationBridge = ChatDictationBridge()
    @State private var dictationCancellables: Set<AnyCancellable> = []

    let profile: ServerProfile
    let target: FastPathTargetSelection
    let isManagedByTabPool: Bool
    let initialScrollState: MacTabScrollState?
    let onScrollStateChanged: ((MacTabScrollState) -> Void)?
    let onDraftDidBecomeNonEmpty: (() -> Void)?
    let onOpenFullWebView: (String) -> Void
    let onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)?
    let onRequestStopSession: (() -> Void)?
    let onOpenInspectorInfo: (() -> Void)?
    let onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)?
    let onOpenArtifacts: (() -> Void)?
    let onRequestNewSession: ((String?, String?) -> Void)?
    let onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)?
    let onToast: (NativeToastPayload) -> Void
    let onApprovalResolved: ((String) -> Void)?
    let onTurnCompleted: (() -> Void)?

    init(
        appState: MacAppState,
        chatStore: NativeChatStore,
        usageStore: NativeUsageStore,
        profile: ServerProfile,
        target: FastPathTargetSelection,
        isManagedByTabPool: Bool = false,
        initialScrollState: MacTabScrollState? = nil,
        onScrollStateChanged: ((MacTabScrollState) -> Void)? = nil,
        onDraftDidBecomeNonEmpty: (() -> Void)? = nil,
        onOpenFullWebView: @escaping (String) -> Void,
        onOpenBrowser: ((NativeBrowserOpenRequest) -> Void)? = nil,
        onRequestStopSession: (() -> Void)? = nil,
        onOpenInspectorInfo: (() -> Void)? = nil,
        onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Void)? = nil,
        onOpenArtifacts: (() -> Void)? = nil,
        onRequestNewSession: ((String?, String?) -> Void)? = nil,
        onSessionResumed: ((String, FastPathTargetSelection, String, [String]) -> Void)? = nil,
        onToast: @escaping (NativeToastPayload) -> Void,
        onApprovalResolved: ((String) -> Void)? = nil,
        onTurnCompleted: (() -> Void)? = nil
    ) {
        self.appState = appState
        self.chatStore = chatStore
        self.usageStore = usageStore
        self.profile = profile
        self.target = target
        self.isManagedByTabPool = isManagedByTabPool
        self.initialScrollState = initialScrollState
        self.onScrollStateChanged = onScrollStateChanged
        self.onDraftDidBecomeNonEmpty = onDraftDidBecomeNonEmpty
        self.onOpenFullWebView = onOpenFullWebView
        self.onOpenBrowser = onOpenBrowser
        self.onRequestStopSession = onRequestStopSession
        self.onOpenInspectorInfo = onOpenInspectorInfo
        self.onOpenChangedFileInInspector = onOpenChangedFileInInspector
        self.onOpenArtifacts = onOpenArtifacts
        self.onRequestNewSession = onRequestNewSession
        self.onSessionResumed = onSessionResumed
        self.onToast = onToast
        self.onApprovalResolved = onApprovalResolved
        self.onTurnCompleted = onTurnCompleted

        Self.installPlatformHooksIfNeeded()
    }

    static func installPlatformHooksIfNeeded() {
        if ChatPlatformQuickLook.presentInlineDataHandler == nil {
            ChatPlatformQuickLook.presentInlineDataHandler = { data, filename, mimeType, isLockedProvider in
                MacQuickLookPresenter.shared.presentInlineData(
                    data: data,
                    filename: filename,
                    mimeType: mimeType,
                    isLockedProvider: isLockedProvider
                )
            }
        }
        if ChatPlatformQuickLook.cancelAllHandler == nil {
            ChatPlatformQuickLook.cancelAllHandler = { reason in
                MacQuickLookPresenter.shared.cancelAndDismissAll(reason: reason)
            }
        }
        if ChatPlatformDropBridge.macWrapContent == nil {
            ChatPlatformDropBridge.macWrapContent = { isDropEnabled, onDropValidated, content in
                AnyView(
                    MacDropHostingView(
                        isDropEnabled: isDropEnabled,
                        onDropValidated: onDropValidated
                    ) {
                        content
                    }
                )
            }
        }
    }

    var body: some View {
        MacNativeChatView(
            chatStore: chatStore,
            usageStore: usageStore,
            dictation: dictationBridge,
            profile: profile,
            target: target,
            isLocked: appState.isLocked,
            memoryWipeSequence: appState.memoryWipeSequence,
            authLogoutSequence: appState.authLogoutSequence,
            cookieProvider: appState.cookieProvider,
            isManagedByTabPool: isManagedByTabPool,
            initialScrollState: initialScrollState,
            onScrollStateChanged: onScrollStateChanged,
            onDraftDidBecomeNonEmpty: onDraftDidBecomeNonEmpty,
            onOpenFullWebView: onOpenFullWebView,
            onOpenBrowser: onOpenBrowser,
            onRequestStopSession: onRequestStopSession,
            onOpenInspectorInfo: onOpenInspectorInfo,
            onOpenChangedFileInInspector: onOpenChangedFileInInspector,
            onOpenArtifacts: onOpenArtifacts,
            onRequestNewSession: onRequestNewSession,
            onSessionResumed: onSessionResumed,
            onToast: onToast,
            onApprovalResolved: onApprovalResolved,
            onTurnCompleted: onTurnCompleted
        )
        .onAppear {
            bindDictationIfNeeded()
        }
    }

    private func bindDictationIfNeeded() {
        guard dictationCancellables.isEmpty else { return }
        dictation.onTranscriptUpdate = { [weak dictationBridge] text in
            dictationBridge?.onTranscriptUpdate?(text)
        }
        dictationBridge.configure(
            isSupported: true,
            start: { [weak dictation] allowCloud in
                await dictation?.start(allowCloudFallback: allowCloud)
            },
            stop: { [weak dictation] in
                dictation?.stop()
            },
            cancel: { [weak dictation] in
                dictation?.cancel()
            },
            dismissCloudDisclosure: { [weak dictation] in
                dictation?.cloudDisclosureMessage = nil
            }
        )
        dictation.$isListening
            .sink { [weak dictationBridge] value in
                dictationBridge?.isListening = value
            }
            .store(in: &dictationCancellables)
        dictation.$cloudDisclosureMessage
            .sink { [weak dictationBridge] value in
                dictationBridge?.cloudDisclosureMessage = value
            }
            .store(in: &dictationCancellables)
        dictation.$errorMessage
            .sink { [weak dictationBridge] value in
                dictationBridge?.errorMessage = value
            }
            .store(in: &dictationCancellables)
    }
}
#endif
