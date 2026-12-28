import Foundation
@testable import PocketAgentCore
import XCTest

final class MacPlatformSecurityTests: XCTestCase {

    // MARK: - Idle Timeout Policy & Preferences

    func testIdleEvaluatorRespectsEnabledLockedTimeoutAndBounds() {
        XCTAssertFalse(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: false, isLocked: false, timeout: .oneMinute, idleSeconds: 600
        ))
        XCTAssertFalse(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: true, isLocked: true, timeout: .oneMinute, idleSeconds: 600
        ))
        XCTAssertFalse(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: true, isLocked: false, timeout: .never, idleSeconds: 99_999
        ))
        XCTAssertFalse(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: true, isLocked: false, timeout: .fiveMinutes, idleSeconds: -1
        ))
        XCTAssertFalse(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: true, isLocked: false, timeout: .fiveMinutes, idleSeconds: .nan
        ))
        XCTAssertFalse(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: true, isLocked: false, timeout: .fiveMinutes, idleSeconds: .infinity
        ))
        XCTAssertFalse(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: true, isLocked: false, timeout: .fiveMinutes, idleSeconds: 299.9
        ))
        XCTAssertTrue(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: true, isLocked: false, timeout: .fiveMinutes, idleSeconds: 300.0
        ))
        XCTAssertTrue(MacAppLockIdleEvaluator.shouldLock(
            isEnabled: true, isLocked: false, timeout: .thirtyMinutes, idleSeconds: 2000.0
        ))
    }

    func testIdlePreferencesStoreDefaultsAndRoundTrip() {
        let suite = "com.shifamily.pocketagent.tests.maclock.\(UUID().uuidString)"
        guard let defaults = UserDefaults(suiteName: suite) else {
            return XCTFail("Failed to create isolated UserDefaults suite")
        }
        defer { defaults.removePersistentDomain(forName: suite) }

        let store = MacAppLockPreferencesStore()
        XCTAssertEqual(store.loadIdleTimeout(from: defaults), .fiveMinutes)
        XCTAssertTrue(store.loadLockOnDisplaySleep(from: defaults))

        store.saveIdleTimeout(.fifteenMinutes, to: defaults)
        store.saveLockOnDisplaySleep(false, to: defaults)
        XCTAssertEqual(store.loadIdleTimeout(from: defaults), .fifteenMinutes)
        XCTAssertFalse(store.loadLockOnDisplaySleep(from: defaults))

        // Invalid persisted raw value falls back cleanly to defaultTimeout.
        defaults.set(12345, forKey: MacAppLockPreferencesStore.idleTimeoutDefaultsKey)
        XCTAssertEqual(store.loadIdleTimeout(from: defaults), .fiveMinutes)
    }

    // MARK: - macOS Capabilities & Locked Menu-Bar Redaction

    func testMacOSDefaultCapabilitiesAdvertiseNativeDropAndZeroPaidFeatures() {
        let caps = BridgeCapabilities.macOSDefault()
        XCTAssertTrue(caps.localNotify)
        XCTAssertTrue(caps.multiWindow)
        XCTAssertTrue(caps.commandPalette)
        XCTAssertTrue(caps.nativeDrop)
        XCTAssertFalse(caps.apns)
        XCTAssertFalse(caps.liveActivities)
    }

    func testLockedMenuBarStatusHidesCountsAndServerName() {
        let model = MacMenuBarStatusFormatter.format(
            snapshot: WidgetSummaryMapper.locked(),
            livePendingApprovals: 9,
            liveFailedCICount: 4
        )
        XCTAssertEqual(model.tone, .locked)
        XCTAssertEqual(model.symbolName, "lock.fill")
        XCTAssertEqual(model.badgeText, "")
        XCTAssertEqual(model.runningAgents, 0)
        XCTAssertEqual(model.pendingApprovals, 0)
        XCTAssertEqual(model.ciFailedCount, 0)
        XCTAssertEqual(model.statusHeadline, "Locked")
    }

    func testWindowTitleAndRouteHandoffAndDiagnosticsLockedPolicies() {
        var machine = WindowTitleStateMachine(isLocked: false, isLoggedOut: false)
        let applied = machine.apply(WindowTitlePayload(title: "Secret Session", subtitle: "prod-01"))
        XCTAssertEqual(applied.title, "Secret Session")

        let redacted = machine.setLocked(true)
        XCTAssertEqual(redacted, .defaultTitle)
        XCTAssertNil(redacted.subtitle)
        XCTAssertFalse(AppLockPolicy.allowsRouteHandoffQR(isLocked: true))
        XCTAssertFalse(AppLockPolicy.allowsDiagnosticsPresentation(isLocked: true))
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .openServerSwitcher, isLocked: true), .deny)
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .openWindow(hashOrUrl: "#/agents"), isLocked: true), .deny)
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .showToast(NativeToastPayload(kind: .info, message: "hi")), isLocked: true), .deny)
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .setKeepAwake(true), isLocked: true), .deferUntilUnlocked)
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .setKeepAwake(false), isLocked: true), .allow)
        XCTAssertEqual(AppLockPolicy.evaluate(bridgeMessage: .setThemeSurface(.defaultTerminal), isLocked: true), .allow)

        // Unlock restores the last unlocked title.
        let restored = machine.setLocked(false)
        XCTAssertEqual(restored.title, "Secret Session")
    }

    func testKeepAwakeReleasesOnLockLogoutAndOfflineAndRetainsWebLeaseAcrossLock() {
        var state = KeepAwakeState()
        let windowA = UUID()
        let profileA = UUID()
        XCTAssertTrue(state.setWebLease(true, for: windowA, profileID: profileA))
        XCTAssertTrue(state.setUserToggle(true))
        XCTAssertEqual(state.activeLeaseCount, 2)

        // Lock drops assertion and resets manual toggle, retaining web lease for unlock.
        XCTAssertFalse(state.setLocked(true))
        XCTAssertEqual(state.activeLeaseCount, 0)
        XCTAssertFalse(state.userToggleEnabled)
        XCTAssertEqual(state.requestedWebLeaseCount, 1)

        // Unlock restores web lease only.
        XCTAssertTrue(state.setLocked(false))
        XCTAssertEqual(state.activeLeaseCount, 1)
        XCTAssertFalse(state.userToggleEnabled)

        // Offline drops assertion; online restores web lease.
        XCTAssertFalse(state.setNetworkConnected(false))
        XCTAssertTrue(state.setNetworkConnected(true))

        // Logout permanently clears web lease for profileA.
        XCTAssertFalse(state.handleLogout(profileID: profileA))
        XCTAssertEqual(state.requestedWebLeaseCount, 0)
    }

    // MARK: - macOS POSIX 0700/0600 & Backup Exclusion Enforcement (Scope #9)

    #if os(macOS)
    private func assertProtectedDirectory(_ url: URL, file: StaticString = #filePath, line: UInt = #line) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(perms, 0o700, "Expected 0700 directory permissions at \(url.path)", file: file, line: line)
        let values = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true, "Expected isExcludedFromBackup=true at \(url.path)", file: file, line: line)
    }

    private func assertProtectedFile(_ url: URL, file: StaticString = #filePath, line: UInt = #line) throws {
        let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        XCTAssertEqual(perms, 0o600, "Expected 0600 file permissions at \(url.path)", file: file, line: line)
        let values = try url.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true, "Expected isExcludedFromBackup=true at \(url.path)", file: file, line: line)
    }

    func testMacOSOnDiskCacheHelpersEnforce0600_0700AndBackupExclusion() throws {
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("pa-mac-perms-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempRoot) }
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)

        // 1. AppGroupPaths + SharedContainerFileIO + OfflineCaptureQueueStore + SharedCaptureHintsStore
        let containerRoot = tempRoot.appendingPathComponent("container", isDirectory: true)
        let paths = AppGroupPaths(rootURL: containerRoot)
        try paths.ensureDirectoriesExist()
        try assertProtectedDirectory(paths.rootURL)
        try assertProtectedDirectory(paths.captureQueueDirectoryURL)
        try assertProtectedDirectory(paths.captureAttachmentsDirectoryURL)

        let profileID = UUID()
        let hintsStore = SharedCaptureHintsStore(paths: paths)
        try hintsStore.save(SharedCaptureHints(profileID: profileID))
        try assertProtectedFile(paths.captureHintsURL)

        let queueStore = OfflineCaptureQueueStore(paths: paths)
        let draft = CaptureDraft(
            profileID: profileID,
            vaultID: "v1",
            destination: .dailyNote,
            text: "Hello macOS",
            attachments: [
                CaptureAttachmentPayload(fileName: "note.txt", mimeType: "text/plain", data: Data("att".utf8)),
            ]
        )
        let enqueueResult = queueStore.enqueue(draft)
        guard case .enqueued(let queuedItem) = enqueueResult else {
            return XCTFail("Expected .enqueued, got \(enqueueResult)")
        }
        try assertProtectedFile(paths.captureQueueIndexURL)
        try assertProtectedFile(paths.captureQueueLockURL)
        if let storedAtt = queuedItem.attachments.first {
            try assertProtectedFile(paths.captureAttachmentsDirectoryURL.appendingPathComponent(storedAtt.storedFileName))
        }

        // 2. PocketAgentEntityCacheStore
        let entityStore = PocketAgentEntityCacheStore(fileURL: paths.entityCacheURL)
        try entityStore.save(PocketAgentEntityCacheSnapshot(profileID: profileID))
        try assertProtectedFile(paths.entityCacheURL)

        // 3. VoiceMemoStagingStore
        let voiceDir = tempRoot.appendingPathComponent("voice", isDirectory: true)
        let voiceStore = VoiceMemoStagingStore(stagingDirectoryURL: voiceDir)
        let target = try voiceStore.prepareRecordingTarget()
        try assertProtectedDirectory(voiceDir)
        try Data("fake-m4a".utf8).write(to: target.fileURL)
        _ = try voiceStore.finalizeRecording(
            id: target.id,
            fileURL: target.fileURL,
            fileName: target.fileName,
            durationSeconds: 1.5
        )
        try assertProtectedFile(target.fileURL)

        // 4. OfflineNotesCache + OfflineStudySyncQueue
        let suite = "com.shifamily.pocketagent.tests.notes.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let notesRoot = tempRoot.appendingPathComponent("notes", isDirectory: true)
        let notesCache = OfflineNotesCache(rootDirectoryURL: notesRoot, defaults: defaults)
        notesCache.setEnabled(true)
        let serverID = profileID.uuidString.lowercased()
        let req = OfflineNoteSyncRequest(
            serverId: serverID,
            vaultId: "v1",
            path: "daily/today.md",
            title: "Today",
            markdown: "# Hello",
            updatedAtMs: 1_700_000_000_000
        )
        let cached = notesCache.upsert(req, forServerID: serverID)
        XCTAssertNotNil(cached)
        let serverDir = notesCache.serverDirectoryURL(forServerID: serverID)
        try assertProtectedDirectory(serverDir)
        let noteFiles = try FileManager.default.contentsOfDirectory(
            at: serverDir.appendingPathComponent("bodies", isDirectory: true),
            includingPropertiesForKeys: nil
        )
        XCTAssertFalse(noteFiles.isEmpty)
        for fileURL in noteFiles {
            try assertProtectedFile(fileURL)
        }

        let studyQueue = OfflineStudySyncQueue(rootDirectoryURL: notesRoot)
        _ = studyQueue.enqueue(
            serverId: serverID,
            vaultId: "v1",
            path: "daily/today.md",
            noteTitle: "Today",
            mastery: 3
        )
        try assertProtectedFile(notesRoot.appendingPathComponent("study-sync-queue.json"))

        // 5. MeetingRecorderStore
        let meetingDir = tempRoot.appendingPathComponent("meeting", isDirectory: true)
        let meetingStore = MeetingRecorderStore(stagingDirectoryURL: meetingDir)
        let started = try meetingStore.beginSession(profileID: profileID, isLocked: false)
        try assertProtectedDirectory(meetingDir)
        try assertProtectedDirectory(started.fileURL.deletingLastPathComponent())
        try assertProtectedFile(meetingDir.appendingPathComponent("manifest.json"))

        // 6. QuickLookTempStaging
        let qlRoot = tempRoot.appendingPathComponent("ql", isDirectory: true)
        let staging = QuickLookTempStaging(baseDirectoryURL: qlRoot)
        let staged = try staging.stage(data: Data("preview".utf8), filename: "doc.txt", mimeType: "text/plain")
        try assertProtectedDirectory(staged.directoryURL)
        try assertProtectedFile(staged.fileURL)

        // 7. WatchComplicationSnapshotStore
        let watchDir = tempRoot.appendingPathComponent("watch", isDirectory: true)
        let watchStore = WatchComplicationSnapshotStore(directoryURL: watchDir)
        try watchStore.save(WatchComplicationMapper.neutralNoData())
        try assertProtectedDirectory(watchDir)
        try assertProtectedFile(watchStore.fileURL)
    }
    #endif
}
