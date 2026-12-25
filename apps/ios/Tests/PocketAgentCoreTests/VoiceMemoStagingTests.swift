import XCTest
@testable import PocketAgentCore

final class VoiceMemoStagingTests: XCTestCase {
    private var tempRoot: URL!
    private var stagingDir: URL!
    private var store: VoiceMemoStagingStore!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentCoreTests-VoiceMemo-\(UUID().uuidString)", isDirectory: true)
        stagingDir = tempRoot.appendingPathComponent("voice-memo-staging", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        store = VoiceMemoStagingStore(stagingDirectoryURL: stagingDir, maxBytes: 1024)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    func testStagingLifecycleUploadCleanupAndCancelCleanup() throws {
        // 1. Prepare -> write fake M4A bytes -> finalize -> load payload -> cleanup on upload
        let target = try store.prepareRecordingTarget(now: Date(timeIntervalSince1970: 1_750_000_000))
        XCTAssertEqual(target.fileURL.deletingLastPathComponent().standardizedFileURL, stagingDir.standardizedFileURL)
        XCTAssertTrue(target.fileName.hasPrefix("voice-memo-"))
        XCTAssertTrue(target.fileName.hasSuffix(".m4a"))
        XCTAssertEqual(store.activeStagedFileCount, 1)

        let fakeM4A = Data([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4D, 0x34, 0x41, 0x20])
        try fakeM4A.write(to: target.fileURL)

        let memo = try store.finalizeRecording(
            id: target.id,
            fileURL: target.fileURL,
            fileName: target.fileName,
            durationSeconds: 12.4
        )
        XCTAssertEqual(memo.byteCount, fakeM4A.count)
        XCTAssertEqual(memo.mimeType, "audio/mp4")
        XCTAssertEqual(memo.durationSeconds, 12.4, accuracy: 0.01)

        let payload = try store.readAttachmentPayload(for: memo)
        XCTAssertEqual(payload.data, fakeM4A)
        XCTAssertEqual(payload.mimeType, "audio/mp4")
        XCTAssertEqual(payload.fileName, memo.fileName)

        // Confirmed upload / enqueue deletes the staged file immediately.
        store.cleanup(memo: memo)
        XCTAssertFalse(FileManager.default.fileExists(atPath: memo.fileURL.path))
        XCTAssertEqual(store.activeStagedFileCount, 0)

        // 2. Cancel / discardAllActive deletes all active staged recordings immediately.
        let cancelTargetA = try store.prepareRecordingTarget()
        let cancelTargetB = try store.prepareRecordingTarget()
        try fakeM4A.write(to: cancelTargetA.fileURL)
        try fakeM4A.write(to: cancelTargetB.fileURL)
        XCTAssertEqual(store.activeStagedFileCount, 2)

        store.discardAllActive()
        XCTAssertEqual(store.activeStagedFileCount, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: cancelTargetA.fileURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: cancelTargetB.fileURL.path))
    }

    func testRejectsAndDeletesEmptyOrOversizedRecordingsAndBlocksOutsidePaths() throws {
        // Empty recording -> deleted & throws .emptyRecording
        let emptyTarget = try store.prepareRecordingTarget()
        try Data().write(to: emptyTarget.fileURL)
        XCTAssertThrowsError(
            try store.finalizeRecording(
                id: emptyTarget.id,
                fileURL: emptyTarget.fileURL,
                fileName: emptyTarget.fileName,
                durationSeconds: 1.0
            )
        ) { error in
            XCTAssertEqual(error as? VoiceMemoStagingError, .emptyRecording)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: emptyTarget.fileURL.path))

        // Oversized recording (> 1024 bytes test cap) -> deleted & throws .exceedsSizeLimit
        let bigTarget = try store.prepareRecordingTarget()
        try Data(repeating: 0xAA, count: 2048).write(to: bigTarget.fileURL)
        XCTAssertThrowsError(
            try store.finalizeRecording(
                id: bigTarget.id,
                fileURL: bigTarget.fileURL,
                fileName: bigTarget.fileName,
                durationSeconds: 5.0
            )
        ) { error in
            XCTAssertEqual(error as? VoiceMemoStagingError, .exceedsSizeLimit(maxBytes: 1024))
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: bigTarget.fileURL.path))

        // Outside path cannot be finalized, read, or deleted by the staging store.
        let outsideFile = tempRoot.appendingPathComponent("important.txt")
        try Data("keep".utf8).write(to: outsideFile)
        XCTAssertThrowsError(
            try store.finalizeRecording(
                id: UUID(),
                fileURL: outsideFile,
                fileName: "important.txt",
                durationSeconds: 1.0
            )
        ) { error in
            XCTAssertEqual(error as? VoiceMemoStagingError, .unsafePath)
        }
        store.cleanup(fileURL: outsideFile)
        XCTAssertTrue(FileManager.default.fileExists(atPath: outsideFile.path))
    }

    func testPrunesStaleOrphansWhilePreservingActiveRecording() throws {
        let active = try store.prepareRecordingTarget()
        try Data("active".utf8).write(to: active.fileURL)

        let orphan = stagingDir.appendingPathComponent("orphan-old.m4a")
        try Data("stale".utf8).write(to: orphan)
        let oldDate = Date(timeIntervalSinceNow: -7200)
        try FileManager.default.setAttributes([.modificationDate: oldDate], ofItemAtPath: orphan.path)

        let freshOrphan = stagingDir.appendingPathComponent("orphan-fresh.m4a")
        try Data("fresh".utf8).write(to: freshOrphan)

        let removed = store.pruneStaleFiles(now: Date(), maxAgeSeconds: 3600)
        XCTAssertEqual(removed, 1)
        XCTAssertFalse(FileManager.default.fileExists(atPath: orphan.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: freshOrphan.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: active.fileURL.path))
    }

    func testLevelNormalizationAndDurationFormatting() {
        XCTAssertEqual(VoiceMemoLevelNormalizer.normalize(averagePowerDecibels: -160), 0.0, accuracy: 0.0001)
        XCTAssertEqual(VoiceMemoLevelNormalizer.normalize(averagePowerDecibels: -60), 0.0, accuracy: 0.0001)
        XCTAssertEqual(VoiceMemoLevelNormalizer.normalize(averagePowerDecibels: 0), 1.0, accuracy: 0.0001)
        XCTAssertEqual(VoiceMemoLevelNormalizer.normalize(averagePowerDecibels: .nan), 0.0, accuracy: 0.0001)
        let mid = VoiceMemoLevelNormalizer.normalize(averagePowerDecibels: -20)
        XCTAssertGreaterThan(mid, 0.4)
        XCTAssertLessThan(mid, 0.8)

        XCTAssertEqual(VoiceMemoLevelNormalizer.formatDuration(0), "0:00")
        XCTAssertEqual(VoiceMemoLevelNormalizer.formatDuration(-5), "0:00")
        XCTAssertEqual(VoiceMemoLevelNormalizer.formatDuration(9.8), "0:09")
        XCTAssertEqual(VoiceMemoLevelNormalizer.formatDuration(65.2), "1:05")
        XCTAssertEqual(VoiceMemoLevelNormalizer.formatDuration(900), "15:00")
    }
}
