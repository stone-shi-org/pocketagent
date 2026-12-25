import XCTest
@testable import PocketAgentCore

private struct UnusedCookieProvider: SessionCookieProvider {
    func cookieHeader(for url: URL) async -> String? {
        "pocketagent_sid=should-never-be-sent"
    }
}

final class CaptureDestinationPolicyTests: XCTestCase {
    private var tempRoot: URL!
    private var paths: AppGroupPaths!
    private var voiceStore: VoiceMemoStagingStore!
    private var queueStore: OfflineCaptureQueueStore!
    private var profile: ServerProfile!

    override func setUpWithError() throws {
        tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("PocketAgentCoreTests-CapturePolicy-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempRoot, withIntermediateDirectories: true)
        paths = AppGroupPaths(rootURL: tempRoot)
        voiceStore = VoiceMemoStagingStore(paths: paths)
        queueStore = OfflineCaptureQueueStore(paths: paths)
        profile = try ServerProfile(name: "Workbox", urlString: "https://workbox.example.com", kind: .standalone)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tempRoot)
    }

    func testAttachmentSupportPerDestination() {
        XCTAssertFalse(CaptureDestinationPolicy.supportsAttachments(.notesClip))
        XCTAssertTrue(CaptureDestinationPolicy.supportsAttachments(.dailyNote))
        XCTAssertTrue(CaptureDestinationPolicy.supportsAttachments(.inboxNote))
        XCTAssertTrue(CaptureDestinationPolicy.supportsAttachments(.pocketAgent))

        let photo = StagedCaptureAttachmentDescriptor(id: UUID(), kind: .file, fileName: "photo.jpg", byteCount: 512)
        let memo = StagedCaptureAttachmentDescriptor(id: UUID(), kind: .voiceMemo, fileName: "voice-memo.m4a", byteCount: 1024)

        XCTAssertEqual(
            CaptureDestinationPolicy.unsentAttachments(for: .notesClip, stagedAttachments: [photo, memo]),
            [photo, memo]
        )
        XCTAssertTrue(CaptureDestinationPolicy.hasUnsentMedia(for: .notesClip, stagedAttachments: [memo]))
        XCTAssertTrue(CaptureDestinationPolicy.hasUnsentMedia(for: .notesClip, stagedAttachments: [], isRecordingVoiceMemo: true))

        for supported: CaptureDestination in [.dailyNote, .inboxNote, .pocketAgent] {
            XCTAssertTrue(CaptureDestinationPolicy.unsentAttachments(for: supported, stagedAttachments: [photo, memo]).isEmpty)
            XCTAssertFalse(CaptureDestinationPolicy.hasUnsentMedia(for: supported, stagedAttachments: [photo, memo], isRecordingVoiceMemo: true))
        }
    }

    func testClipWithStagedVoiceMemoOrAttachmentIsBlockedAndNeverCleaned() throws {
        // Stage a real M4A file on disk to prove blocked Clip leaves it completely intact.
        let target = try voiceStore.prepareRecordingTarget()
        let audioBytes = Data([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4D, 0x34, 0x41, 0x20])
        try audioBytes.write(to: target.fileURL)
        let memo = try voiceStore.finalizeRecording(
            id: target.id,
            fileURL: target.fileURL,
            fileName: target.fileName,
            durationSeconds: 7.5
        )
        let memoDesc = StagedCaptureAttachmentDescriptor(
            id: memo.id,
            kind: .voiceMemo,
            fileName: memo.fileName,
            byteCount: memo.byteCount
        )
        let photoDesc = StagedCaptureAttachmentDescriptor(
            id: UUID(),
            kind: .file,
            fileName: "whiteboard.jpg",
            byteCount: 2048
        )

        // 1. Clip + URL + staged voice memo -> blocked
        let memoOnly = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .notesClip,
                hasVault: true,
                urlText: "https://example.com/article",
                stagedAttachments: [memoDesc]
            )
        )
        XCTAssertEqual(
            memoOnly,
            .blocked(.attachmentsUnsupportedByDestination(destination: .notesClip, unsentCount: 1, includesVoiceMemo: true))
        )
        XCTAssertTrue(memoOnly.blocker?.userMessage.contains("voice memos") == true)
        XCTAssertTrue(FileManager.default.fileExists(atPath: memo.fileURL.path))

        // 2. Clip + URL + staged photo + voice memo -> blocked with combined hint
        let photoAndMemo = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .notesClip,
                hasVault: true,
                urlText: "https://example.com/article",
                stagedAttachments: [photoDesc, memoDesc]
            )
        )
        XCTAssertEqual(
            photoAndMemo,
            .blocked(.attachmentsUnsupportedByDestination(destination: .notesClip, unsentCount: 2, includesVoiceMemo: true))
        )
        XCTAssertTrue(photoAndMemo.blocker?.userMessage.contains("attachments or voice memos") == true)

        // 3. Clip + URL + actively recording voice memo -> blocked before stopping/deleting
        let recordingActive = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .notesClip,
                hasVault: true,
                urlText: "https://example.com/article",
                stagedAttachments: [],
                isRecordingVoiceMemo: true
            )
        )
        XCTAssertEqual(
            recordingActive,
            .blocked(.attachmentsUnsupportedByDestination(destination: .notesClip, unsentCount: 1, includesVoiceMemo: true))
        )

        // 4. Defensive check: even if postCommitCleanup is called with a Clip plan, it NEVER deletes staged media.
        let syntheticClipPlan = CaptureCommitPlan(
            destination: .notesClip,
            sentFileAttachmentIDs: [photoDesc.id],
            sentVoiceMemoID: memo.id,
            urlString: "https://example.com/article",
            bodyText: "",
            title: nil
        )
        XCTAssertEqual(
            CaptureDestinationPolicy.postCommitCleanup(for: syntheticClipPlan, outcome: .delivered),
            .keepAll
        )
        XCTAssertEqual(
            CaptureDestinationPolicy.postCommitCleanup(for: syntheticClipPlan, outcome: .queuedOffline),
            .keepAll
        )
        XCTAssertTrue(FileManager.default.fileExists(atPath: memo.fileURL.path))

        // 5. Explicit discard / App Lock teardown still deletes the staged voice file immediately.
        voiceStore.discardAllActive()
        XCTAssertFalse(FileManager.default.fileExists(atPath: memo.fileURL.path))
    }

    func testPostCommitCleanupRemovesOnlyConfirmedSentItemsAndFailureKeepsEverything() throws {
        let target = try voiceStore.prepareRecordingTarget()
        try Data("fake-m4a-data".utf8).write(to: target.fileURL)
        let memo = try voiceStore.finalizeRecording(
            id: target.id,
            fileURL: target.fileURL,
            fileName: target.fileName,
            durationSeconds: 4.0
        )

        let sentPhotoID = UUID()
        let extraUnsentPhotoID = UUID()
        let sentPhoto = StagedCaptureAttachmentDescriptor(id: sentPhotoID, kind: .file, fileName: "a.jpg", byteCount: 500)
        let memoDesc = StagedCaptureAttachmentDescriptor(id: memo.id, kind: .voiceMemo, fileName: memo.fileName, byteCount: memo.byteCount)

        let validation = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .dailyNote,
                hasVault: true,
                noteText: "Voice recap",
                stagedAttachments: [sentPhoto, memoDesc]
            )
        )
        let plan = try XCTUnwrap(validation.plan)
        XCTAssertEqual(plan.sentFileAttachmentIDs, [sentPhotoID])
        XCTAssertEqual(plan.sentVoiceMemoID, memo.id)

        // Failed delivery/enqueue -> keep ALL staged attachments and voice memo on disk!
        let onFailure = CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .failed)
        XCTAssertEqual(onFailure, .keepAll)
        XCTAssertEqual(
            CaptureDestinationPolicy.remainingAttachmentIDs(from: [sentPhotoID, extraUnsentPhotoID], after: onFailure),
            [sentPhotoID, extraUnsentPhotoID]
        )
        XCTAssertTrue(FileManager.default.fileExists(atPath: memo.fileURL.path))

        // Confirmed offline enqueue -> cleans ONLY the exact sent IDs, never an extra unsent ID!
        let onQueued = CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .queuedOffline)
        XCTAssertEqual(onQueued.fileAttachmentIDsToRemove, [sentPhotoID])
        XCTAssertEqual(onQueued.voiceMemoIDToCleanup, memo.id)
        XCTAssertEqual(
            CaptureDestinationPolicy.remainingAttachmentIDs(from: [sentPhotoID, extraUnsentPhotoID], after: onQueued),
            [extraUnsentPhotoID]
        )

        // Confirmed server delivery -> cleans ONLY the exact sent IDs and deletes the committed memo file.
        let onDelivered = CaptureDestinationPolicy.postCommitCleanup(for: plan, outcome: .delivered)
        XCTAssertEqual(onDelivered.fileAttachmentIDsToRemove, [sentPhotoID])
        XCTAssertEqual(onDelivered.voiceMemoIDToCleanup, memo.id)
        if let memoID = onDelivered.voiceMemoIDToCleanup, memoID == memo.id {
            voiceStore.cleanup(memo: memo)
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: memo.fileURL.path))
    }

    func testAllDestinationsPreserveTextURLTitleAndEnforceBoundsAndAppLock() throws {
        let scan = StagedCaptureAttachmentDescriptor(id: UUID(), kind: .file, fileName: "scan.pdf", byteCount: 4096)

        // 1. Daily Note folds title into body when URL is absent so switching from Inbox never drops it.
        let dailyFromInbox = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .dailyNote,
                hasVault: true,
                noteText: "Check cache invalidation",
                titleText: "Architecture Review",
                stagedAttachments: [scan]
            )
        )
        let dailyPlan = try XCTUnwrap(dailyFromInbox.plan)
        XCTAssertNil(dailyPlan.title)
        XCTAssertEqual(dailyPlan.bodyText, "Architecture Review\n\nCheck cache invalidation")
        XCTAssertEqual(dailyPlan.sentFileAttachmentIDs, [scan.id])

        // 2. Inbox Note keeps dedicated title + carries URL in body + sends attachments.
        let inbox = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .inboxNote,
                hasVault: true,
                urlText: "https://example.com/spec",
                noteText: "Design notes",
                titleText: "Spec",
                stagedAttachments: [scan]
            )
        )
        let inboxPlan = try XCTUnwrap(inbox.plan)
        XCTAssertEqual(inboxPlan.title, "Spec")
        XCTAssertEqual(inboxPlan.urlString, "https://example.com/spec")
        XCTAssertEqual(inboxPlan.bodyText, "Design notes\n\n[Spec](https://example.com/spec)")
        XCTAssertEqual(inboxPlan.sentFileAttachmentIDs, [scan.id])

        // 3. Pocket Agent: new chat keeps dedicated title; existing chat folds title into body; attachment-only allowed.
        let newChat = try XCTUnwrap(CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .pocketAgent,
                hasVault: false,
                noteText: "Summarize this PDF",
                titleText: "Paper Chat",
                isExistingChat: false,
                stagedAttachments: [scan]
            )
        ).plan)
        XCTAssertEqual(newChat.title, "Paper Chat")
        XCTAssertEqual(newChat.bodyText, "Summarize this PDF")

        let existingChat = try XCTUnwrap(CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .pocketAgent,
                hasVault: false,
                noteText: "Follow-up",
                titleText: "Context Heading",
                isExistingChat: true,
                stagedAttachments: [scan]
            )
        ).plan)
        XCTAssertNil(existingChat.title)
        XCTAssertEqual(existingChat.bodyText, "Context Heading\n\nFollow-up")

        let attachmentOnlyAgent = try XCTUnwrap(CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .pocketAgent,
                hasVault: false,
                stagedAttachments: [scan]
            )
        ).plan)
        XCTAssertEqual(attachmentOnlyAgent.bodyText, "")
        XCTAssertEqual(attachmentOnlyAgent.sentFileAttachmentIDs, [scan.id])

        // 4. Notes Clip with URL + note + leftover title folds title into clip note (no attachments).
        let cleanClip = try XCTUnwrap(CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination: .notesClip,
                hasVault: true,
                urlText: "https://arxiv.org/abs/2501.00001",
                noteText: "Read section 3",
                titleText: "Great Paper"
            )
        ).plan)
        XCTAssertEqual(cleanClip.urlString, "https://arxiv.org/abs/2501.00001")
        XCTAssertEqual(cleanClip.bodyText, "Great Paper\n\nRead section 3")
        XCTAssertTrue(cleanClip.sentFileAttachmentIDs.isEmpty)
        XCTAssertNil(cleanClip.sentVoiceMemoID)

        // 5. Non-empty invalid URL field is blocked on ALL destinations instead of silently dropped.
        for dest in CaptureDestination.allCases {
            let res = CaptureDestinationPolicy.validate(
                CaptureSubmissionInput(
                    destination: dest,
                    hasVault: true,
                    urlText: "not-a-valid-url",
                    noteText: "Keep my text"
                )
            )
            XCTAssertEqual(res, .blocked(.invalidURLField), "Expected invalidURLField for \(dest)")
        }

        // 6. Voice memo counts against the 5-attachment cap and remainingAttachmentSlots.
        XCTAssertEqual(
            CaptureDestinationPolicy.remainingAttachmentSlots(stagedFileCount: 4, hasVoiceMemo: true, destination: .dailyNote),
            0
        )
        XCTAssertEqual(
            CaptureDestinationPolicy.remainingAttachmentSlots(stagedFileCount: 0, hasVoiceMemo: false, destination: .notesClip),
            0
        )
        let fiveFiles = (0..<5).map { idx in
            StagedCaptureAttachmentDescriptor(id: UUID(), kind: .file, fileName: "f\(idx).png", byteCount: 10)
        }
        let memo = StagedCaptureAttachmentDescriptor(id: UUID(), kind: .voiceMemo, fileName: "m.m4a", byteCount: 10)
        XCTAssertEqual(
            CaptureDestinationPolicy.validate(
                CaptureSubmissionInput(
                    destination: .inboxNote,
                    hasVault: true,
                    stagedAttachments: fiveFiles + [memo]
                )
            ),
            .blocked(.tooManyAttachments(count: 6, maxAllowed: 5))
        )

        // 7. App Lock always blocks submission regardless of destination/content.
        XCTAssertEqual(
            CaptureDestinationPolicy.validate(
                CaptureSubmissionInput(
                    destination: .pocketAgent,
                    isLocked: true,
                    hasVault: true,
                    noteText: "Secret note"
                )
            ),
            .blocked(.locked)
        )
    }

    func testQueueStoreTransportAndShareExtractorRejectClipWithAttachments() async {
        let attachment = CaptureAttachmentPayload(
            fileName: "memo.m4a",
            mimeType: "audio/mp4",
            data: Data("audio-bytes".utf8)
        )

        // 1. OfflineCaptureQueueStore rejects Notes Clip draft with attachments.
        let clipWithAttachment = CaptureDraft(
            profileID: profile.id,
            vaultID: "vault-1",
            destination: .notesClip,
            urlString: "https://example.com/post",
            text: "note",
            attachments: [attachment]
        )
        XCTAssertEqual(
            queueStore.enqueue(clipWithAttachment),
            .rejected(.attachmentsUnsupportedByDestination(.notesClip))
        )
        XCTAssertTrue(queueStore.allItems().isEmpty)

        // 2. URLSessionCaptureTransport fails before making any network request when Clip carries attachments.
        let transport = URLSessionCaptureTransport(cookieProvider: UnusedCookieProvider())
        let delivery = await transport.send(
            profile: profile,
            hostID: nil,
            vaultID: "vault-1",
            plannerChatID: nil,
            destination: .notesClip,
            captureID: "ios-test-1",
            urlString: "https://example.com/post",
            text: "note",
            title: nil,
            attachments: [attachment]
        )
        if case .permanentFailure(let message) = delivery {
            XCTAssertTrue(message.contains("can't include attachments"))
        } else {
            XCTFail("Expected permanentFailure for Clip with attachments, got \(delivery)")
        }

        // 3. SharePayloadExtractor.canSubmit rejects Clip when shared payload includes attachments.
        let sharedURLAndImage = SharePayloadExtractor.extract(
            urls: ["https://example.com/post"],
            attachments: [ShareAttachmentInput(fileName: "shot.png", mimeType: "image/png", byteCount: 128)]
        )
        XCTAssertFalse(
            SharePayloadExtractor.canSubmit(
                payload: sharedURLAndImage,
                destination: .notesClip,
                noteText: "",
                hasVault: true
            )
        )
        XCTAssertTrue(
            SharePayloadExtractor.canSubmit(
                payload: sharedURLAndImage,
                destination: .dailyNote,
                noteText: "",
                hasVault: true
            )
        )
    }
}
