import Combine
import Foundation
import XCTest
@testable import PocketAgentCore
#if canImport(UIKit)
import CoreGraphics
import UIKit
@testable import PocketAgentUI
#endif

/// Unit tests for PA-446 polish: iPad Mac keyboard shortcuts (tabs, inspector, sidebar,
/// New, Diff), multitasking wide <-> narrow transitions with a running turn, 10 open
/// tabs performance / chrome-signature throttling, and 13-inch / external display layout.
@MainActor
final class IPadPolishTests: XCTestCase {
    private struct StubCookieProvider: SessionCookieProvider {
        func cookieHeader(for url: URL) async -> String? {
            "pocketagent_sid=stub"
        }
    }

    private func makeTempCache() -> OfflineNotesCache {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("PA446PolishTests-\(UUID().uuidString)", isDirectory: true)
        let suiteName = "PA446PolishTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        return OfflineNotesCache(rootDirectoryURL: dir, defaults: defaults)
    }

    private func codingTarget(_ id: String, title: String? = nil) -> FastPathTargetSelection {
        .codingSession(
            sessionID: id,
            hostID: nil,
            title: title ?? "Session \(id)",
            agentDisplayName: "Claude Code",
            cwd: "/src/app",
            isLive: true
        )
    }

    // MARK: - 1. Keyboard Shortcuts: Tabs, Inspector, Sidebar, New, Diff & App Lock Blocking

    func testIPadMacShortcutsDoNotClashWithSystemShortcutsAndBlockUnderAppLock() {
        let padSpecs = HardwareKeyCatalog.specs(isPad: true, isLocked: false)
        let byID = Dictionary(uniqueKeysWithValues: padSpecs.map { ($0.id, $0) })

        // Tabs
        XCTAssertEqual(byID["cmd-t"]?.action, .newTab)
        XCTAssertEqual(byID["cmd-w"]?.action, .closeTab)
        XCTAssertEqual(byID["cmd-shift-left-bracket"]?.action, .previousTab)
        XCTAssertEqual(byID["cmd-shift-right-bracket"]?.action, .nextTab)

        // Inspector, Sidebar, Diff, Files
        XCTAssertEqual(byID["cmd-opt-i"]?.action, .toggleWorkspaceInspector)
        XCTAssertEqual(byID["cmd-ctrl-s"]?.action, .toggleSidebar)
        XCTAssertEqual(byID["cmd-shift-d"]?.action, .openDiff)
        XCTAssertEqual(byID["cmd-shift-o"]?.action, .openFiles)

        // New menu actions
        XCTAssertEqual(byID["cmd-shift-n"]?.action, .newCodingSession)
        XCTAssertEqual(byID["cmd-opt-n"]?.action, .newPocketAgentChat)
        XCTAssertEqual(byID["cmd-opt-k"]?.action, .openQuickCapture)
        XCTAssertEqual(byID["cmd-opt-v"]?.action, .openVoiceMode)
        XCTAssertEqual(byID["cmd-opt-r"]?.action, .openMeetingRecorder)

        // None may clash with iPadOS system shortcuts (⌘H, ⌘Q, ⌘Space, ⌘Tab, ⌘⇧V, ⌥Space)
        for spec in padSpecs {
            if spec.modifiers == [.command] {
                XCTAssertNotEqual(spec.input, .character("h"))
                XCTAssertNotEqual(spec.input, .character("q"))
                XCTAssertNotEqual(spec.input, .character(" "))
                XCTAssertNotEqual(spec.input, .character("\t"))
            }
            if spec.modifiers == [.command, .shift] {
                XCTAssertNotEqual(spec.input, .character("v"), "⌘⇧V clashes with Paste and Match Style")
            }
            if spec.modifiers == [.alternate] {
                XCTAssertNotEqual(spec.input, .character(" "), "⌥Space clashes with non-breaking space")
            }
        }

        // Every shortcut is completely blocked when App Lock is active
        XCTAssertTrue(HardwareKeyCatalog.specs(isPad: true, isLocked: true).isEmpty)
        for spec in padSpecs {
            XCTAssertNil(HardwareKeyCatalog.spec(id: spec.id, isLocked: true))
        }
    }

    // MARK: - 2. Performance with 10 Open Tabs & High-Frequency Streaming Isolation

    func testTenOpenTabsMaintainBoundedPoolAndSuppressPerKeystrokeOuterChromeRerenders() async {
        let store = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            maxConnectedTabs: 4,
            networkOnlineProvider: { true }
        )

        // Open 10 permanent tabs (simulating a heavy iPad multi-session workflow)
        var targets: [FastPathTargetSelection] = []
        for idx in 1...10 {
            let target = codingTarget("s\(idx)", title: "Chat \(idx)")
            targets.append(target)
            _ = store.openPermanent(target)
        }

        XCTAssertEqual(store.state.tabs.count, 10)
        XCTAssertTrue(store.state.shouldShowTabBar)
        XCTAssertEqual(store.state.connectedTabIDs.count, 4, "LRU pool stays bounded to 4 live stores across 10 open tabs")
        XCTAssertEqual(store.activeTarget, targets[9])

        // Cycle through tabs via keyboard actions (previousTab / nextTab)
        _ = store.selectPreviousTab()
        XCTAssertEqual(store.activeTarget, targets[8])
        _ = store.selectNextTab()
        XCTAssertEqual(store.activeTarget, targets[9])

        // Typing into the active tab's composer draft must NOT spam `MacSessionTabStore.objectWillChange`
        let activeChat = store.activeChatStore
        var outerChangeCount = 0
        let cancellable = store.objectWillChange.sink { _ in
            outerChangeCount += 1
        }
        defer { cancellable.cancel() }

        for i in 0..<25 {
            activeChat.draftText = "Streaming draft keystroke \(i)"
        }
        await Task.yield()
        try? await Task.sleep(nanoseconds: 30_000_000)

        XCTAssertEqual(
            outerChangeCount,
            0,
            "High-frequency draftText edits must not re-render outer shell / 10-tab strip"
        )
    }

    // MARK: - 3. Multitasking: Wide <-> Narrow Transition Preserves Active & Background Tabs

    func testWideToNarrowNavigationPreservesDraftProtectedTabWithoutClobbering() {
        let store = MacSessionTabStore(
            cookieProvider: StubCookieProvider(),
            offlineNotesCache: makeTempCache(),
            isLocked: false,
            maxConnectedTabs: 4,
            networkOnlineProvider: { true }
        )

        let tabA = codingTarget("running-a", title: "Active Turn A")
        let tabB = codingTarget("compact-b", title: "Compact Pick B")

        // Open Tab A in wide mode and stage an unsent draft (simulating active turn / work in progress)
        _ = store.openPreview(tabA)
        let storeA = store.chatStore(for: tabA.id)
        storeA.draftText = "Keep working on PA-446"
        XCTAssertTrue(store.evictionProtectedTabIDs.contains(tabA.id))

        // Transition to compact/narrow mode and pick Chat B:
        // RootShellView syncs via `openPreview(tabB)`, which promotes protected Tab A
        // instead of overwriting Tab A's pooled store.
        _ = store.openPreview(tabB)
        XCTAssertEqual(store.state.tabs.map(\.id), [tabA.id, tabB.id])
        XCTAssertEqual(store.activeTarget, tabB)
        XCTAssertTrue(store.chatStore(for: tabA.id) === storeA, "Tab A's store instance must remain untouched")
        XCTAssertFalse(store.chatStore(for: tabB.id) === storeA, "Tab B must receive its own distinct store")
        XCTAssertEqual(storeA.draftText, "Keep working on PA-446")

        // Transition back to wide mode: both tabs remain intact and Tab A is still connected
        XCTAssertTrue(store.state.isConnected(tabA.id))
        XCTAssertTrue(store.state.isConnected(tabB.id))
    }

    // MARK: - 4. External Display & 13-inch iPad Widths

    #if canImport(UIKit)
    func testThirteenInchAndExternalDisplayWidthsKeepSidebarAndInspectorBalanced() {
        // 13-inch iPad Pro portrait (1032x1376): sidebar overlay, inspector sheet
        let pro13Portrait = CGSize(width: 1032, height: 1376)
        XCTAssertFalse(IPadWideLayoutPolicy.canDockSidebar(containerSize: pro13Portrait))
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(containerSize: pro13Portrait, isSidebarOpen: false),
            .sheet
        )

        // 13-inch iPad Pro landscape (1376x1032): sidebar docked (capped at 288 pt), inspector docked
        let pro13Landscape = CGSize(width: 1376, height: 1032)
        XCTAssertTrue(IPadWideLayoutPolicy.canDockSidebar(containerSize: pro13Landscape))
        XCTAssertEqual(IPadWideLayoutPolicy.sidebarWidth(forContainerWidth: pro13Landscape.width), 288)
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(containerSize: pro13Landscape, isSidebarOpen: true),
            .dockedSideBySide
        )

        // External 2560x1440 monitor: sidebar stays capped at 288 pt, inspector docks cleanly,
        // and centered popover anchor stays strictly inside safe area.
        let external4K = CGSize(width: 2560, height: 1440)
        XCTAssertTrue(IPadWideLayoutPolicy.canDockSidebar(containerSize: external4K))
        XCTAssertEqual(IPadWideLayoutPolicy.sidebarWidth(forContainerWidth: external4K.width), 288)
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(containerSize: external4K, isSidebarOpen: true),
            .dockedSideBySide
        )

        let anchor = ExternalDisplayLayout.centeredPopoverAnchor(
            boundsWidth: 2560,
            boundsHeight: 1440,
            safeTop: 24,
            safeBottom: 20,
            safeLeading: 0,
            safeTrailing: 0
        )
        XCTAssertEqual(anchor.x, 1280, accuracy: 0.5)
        XCTAssertEqual(anchor.y, 722, accuracy: 0.5)

        // Narrow Stage Manager / Split View (678x1024): sidebar overlay, inspector sheet
        let narrowSplit = CGSize(width: 678, height: 1024)
        XCTAssertFalse(IPadWideLayoutPolicy.canDockSidebar(containerSize: narrowSplit))
        XCTAssertEqual(
            IPadWideLayoutPolicy.inspectorPresentationMode(containerSize: narrowSplit, isSidebarOpen: false),
            .sheet
        )
    }
    #endif

    // MARK: - 5. On By Default on iPad Only (PA-446)

    func testNewIPadInstallDefaultsFastPathAndNativeTerminalOn() {
        let suiteName = "PA446DefaultOn.iPadFresh.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        XCTAssertNil(defaults.object(forKey: FastPathRouter.enabledPreferenceKey))
        XCTAssertNil(defaults.object(forKey: FastPathRouter.nativeTerminalEnabledPreferenceKey))

        let router = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(router.isFastPathEnabled, "Fresh iPad install must default Native Fast-Path ON")
        XCTAssertEqual(router.activeSurface, .native)
        XCTAssertTrue(router.shouldShowNativeSurface)
        XCTAssertTrue(router.isNativeTerminalEnabled, "Native PTY Terminal defaults ON when unset")
        XCTAssertTrue(router.shouldUseNativeTerminal, "Native PTY Terminal follows Fast-Path ON default on iPad")

        #if canImport(UIKit)
        XCTAssertTrue(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: router.isFastPathEnabled,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: router.activeSurface
            ),
            "Fresh regular-width iPad install opens the redesigned native layout immediately"
        )
        #endif
    }

    func testIPadWhereUserTurnedSwitchOffStaysOffAcrossRelaunch() {
        let suiteName = "PA446DefaultOn.iPadOptOut.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        // User starts on iPad (default ON), then turns Native Fast-Path OFF.
        let initial = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(initial.isFastPathEnabled)
        initial.setFastPathEnabled(false)
        XCTAssertNotNil(defaults.object(forKey: FastPathRouter.enabledPreferenceKey))
        XCTAssertEqual(defaults.bool(forKey: FastPathRouter.enabledPreferenceKey), false)

        // Relaunching on iPad must honor the explicit stored `false` (not override with default ON).
        let relaunched = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertFalse(relaunched.isFastPathEnabled, "Explicitly turned-off iPad must stay OFF")
        XCTAssertEqual(relaunched.activeSurface, .webView(.fastPathDisabled))
        XCTAssertFalse(relaunched.shouldShowNativeSurface)
        XCTAssertFalse(relaunched.shouldUseNativeTerminal, "Native PTY Terminal stays inactive when Fast-Path is OFF")

        // Pre-existing explicit `false` written by an older version before PA-446 is also respected.
        let legacySuite = "PA446DefaultOn.iPadLegacyFalse.\(UUID().uuidString)"
        let legacyDefaults = UserDefaults(suiteName: legacySuite)!
        defer { legacyDefaults.removePersistentDomain(forName: legacySuite) }
        legacyDefaults.set(false, forKey: FastPathRouter.enabledPreferenceKey)

        let upgraded = FastPathRouter(
            defaults: legacyDefaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertFalse(upgraded.isFastPathEnabled)
        XCTAssertEqual(upgraded.activeSurface, .webView(.fastPathDisabled))
    }

    func testNewIPhoneInstallStaysOffByDefaultUnchanged() {
        let suiteName = "PA446DefaultOn.iPhoneFresh.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: false)
        )
        XCTAssertFalse(router.isFastPathEnabled, "iPhone must stay OFF by default")
        XCTAssertEqual(router.activeSurface, .webView(.fastPathDisabled))
        XCTAssertFalse(router.shouldShowNativeSurface)
        XCTAssertFalse(router.shouldUseNativeTerminal)
    }

    func testIPadNativePTYTerminalExplicitOffPreservedWhileFastPathStaysOn() {
        let suiteName = "PA446DefaultOn.iPadTerminalOff.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(router.shouldUseNativeTerminal)
        router.setNativeTerminalEnabled(false)
        XCTAssertTrue(router.isFastPathEnabled)
        XCTAssertFalse(router.shouldUseNativeTerminal)

        let relaunched = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertTrue(relaunched.isFastPathEnabled)
        XCTAssertFalse(relaunched.isNativeTerminalEnabled)
        XCTAssertFalse(relaunched.shouldUseNativeTerminal)
    }

    func testIPadFirstTimeSignInAndOneTapFullWebHandoffWorkWithDefaultOn() {
        let suiteName = "PA446DefaultOn.iPadFirstSignIn.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let router = FastPathRouter(
            defaults: defaults,
            defaultEnabled: FastPathRouter.defaultFastPathEnabled(isPad: true)
        )
        XCTAssertEqual(router.activeSurface, .native)

        // First-time sign-in hits 401 -> hands off cleanly to full-screen WebView login
        router.handleUnauthorizedHandoff()
        XCTAssertEqual(router.activeSurface, .webView(.authRequired))
        XCTAssertTrue(router.shouldMountWebView)
        XCTAssertFalse(router.canReturnToNativeHome)
        #if canImport(UIKit)
        XCTAssertFalse(
            IPadWideLayoutPolicy.usesWideIPadLayout(
                isPad: true,
                isRegularHorizontalSizeClass: true,
                isFastPathEnabled: router.isFastPathEnabled,
                hasActiveProfile: true,
                isLocked: false,
                activeSurface: router.activeSurface
            ),
            "Auth-required login screen must render full-screen without wide native overlay"
        )
        #endif

        // Completing WebView login returns automatically to the native layout
        router.handleAuthenticatedChanged(true)
        XCTAssertEqual(router.activeSurface, .native)
        XCTAssertTrue(router.shouldShowNativeSurface)

        // Full Web stays one tap away and returns cleanly to Native Home
        router.handoffToWebView(reason: .fullWebView)
        XCTAssertEqual(router.activeSurface, .webView(.fullWebView))
        XCTAssertTrue(router.canReturnToNativeHome)
        router.returnToNativeHome()
        XCTAssertEqual(router.activeSurface, .native)
    }
}
