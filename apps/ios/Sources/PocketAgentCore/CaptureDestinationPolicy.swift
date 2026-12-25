import Foundation

/// Lightweight descriptor of a staged attachment (photo, scan, file, or voice memo)
/// evaluated by `CaptureDestinationPolicy` without coupling to UI or audio types.
public struct StagedCaptureAttachmentDescriptor: Equatable, Hashable, Identifiable, Sendable {
    public enum Kind: String, Equatable, Hashable, Sendable {
        case file
        case voiceMemo
    }

    public let id: UUID
    public let kind: Kind
    public let fileName: String
    public let byteCount: Int

    public init(id: UUID, kind: Kind, fileName: String, byteCount: Int) {
        self.id = id
        self.kind = kind
        self.fileName = FilenameSanitizer.sanitize(fileName, fallback: "attachment")
        self.byteCount = max(0, byteCount)
    }
}

/// Snapshot of staged Quick Capture composer inputs validated by `CaptureDestinationPolicy`.
public struct CaptureSubmissionInput: Equatable, Sendable {
    public let destination: CaptureDestination
    public let isLocked: Bool
    public let hasServerProfile: Bool
    public let hasVault: Bool
    public let urlText: String
    public let noteText: String
    public let titleText: String
    public let isExistingChat: Bool
    public let stagedAttachments: [StagedCaptureAttachmentDescriptor]
    public let isRecordingVoiceMemo: Bool

    public init(
        destination: CaptureDestination,
        isLocked: Bool = false,
        hasServerProfile: Bool = true,
        hasVault: Bool = true,
        urlText: String = "",
        noteText: String = "",
        titleText: String = "",
        isExistingChat: Bool = false,
        stagedAttachments: [StagedCaptureAttachmentDescriptor] = [],
        isRecordingVoiceMemo: Bool = false
    ) {
        self.destination = destination
        self.isLocked = isLocked
        self.hasServerProfile = hasServerProfile
        self.hasVault = hasVault
        self.urlText = urlText
        self.noteText = noteText
        self.titleText = titleText
        self.isExistingChat = isExistingChat
        self.stagedAttachments = stagedAttachments
        self.isRecordingVoiceMemo = isRecordingVoiceMemo
    }
}

/// Explicit reason a Quick Capture submission cannot proceed without losing or violating data.
public enum CaptureSubmissionBlocker: Equatable, Sendable {
    case locked
    case noServerConfigured
    case attachmentsUnsupportedByDestination(
        destination: CaptureDestination,
        unsentCount: Int,
        includesVoiceMemo: Bool
    )
    case tooManyAttachments(count: Int, maxAllowed: Int)
    case attachmentTooLarge(fileName: String, maxBytes: Int)
    case invalidURLField
    case missingVault
    case missingURLForClip
    case emptyContent

    public var userMessage: String {
        switch self {
        case .locked:
            return "Unlock PocketAgent to capture."
        case .noServerConfigured:
            return "Connect a PocketAgent server first."
        case .attachmentsUnsupportedByDestination(let destination, let unsentCount, let includesVoiceMemo):
            let destName = destination.displayName
            if includesVoiceMemo && unsentCount > 1 {
                return "\(destName) can't include attachments or voice memos — remove them or pick Daily Note, Inbox, or Pocket Agent."
            }
            if includesVoiceMemo {
                return "\(destName) can't include voice memos — remove the recording or pick Daily Note, Inbox, or Pocket Agent."
            }
            return "\(destName) can't include attachments — remove them or pick Daily Note, Inbox, or Pocket Agent."
        case .tooManyAttachments(let count, let maxAllowed):
            let extra = max(1, count - maxAllowed)
            return "At most \(maxAllowed) attachments (including a voice memo) can be sent at once — remove \(extra) to continue."
        case .attachmentTooLarge(let fileName, let maxBytes):
            let maxMB = max(1, maxBytes / (1024 * 1024))
            return "\"\(fileName)\" exceeds the \(maxMB) MB upload limit."
        case .invalidURLField:
            return "Enter a valid http:// or https:// URL, or clear the URL field."
        case .missingVault:
            return "No cached Notes vault selected — connect online once to load your vaults."
        case .missingURLForClip:
            return "Enter a valid http:// or https:// URL to clip."
        case .emptyContent:
            return "Add text, a URL, an attachment, or a voice memo."
        }
    }
}

/// Immutable plan recording the exact staged items and composed payload that will be
/// transmitted or durably queued for a validated submission attempt.
public struct CaptureCommitPlan: Equatable, Sendable {
    public let destination: CaptureDestination
    public let sentFileAttachmentIDs: Set<UUID>
    public let sentVoiceMemoID: UUID?
    public let urlString: String?
    public let bodyText: String
    public let title: String?

    public init(
        destination: CaptureDestination,
        sentFileAttachmentIDs: Set<UUID>,
        sentVoiceMemoID: UUID?,
        urlString: String?,
        bodyText: String,
        title: String?
    ) {
        self.destination = destination
        self.sentFileAttachmentIDs = sentFileAttachmentIDs
        self.sentVoiceMemoID = sentVoiceMemoID
        self.urlString = urlString
        self.bodyText = bodyText
        self.title = title
    }

    public var hasSentVoiceMemo: Bool {
        sentVoiceMemoID != nil
    }

    public var totalSentAttachmentCount: Int {
        sentFileAttachmentIDs.count + (sentVoiceMemoID != nil ? 1 : 0)
    }
}

public enum CaptureSubmissionValidation: Equatable, Sendable {
    case ready(CaptureCommitPlan)
    case blocked(CaptureSubmissionBlocker)

    public var isReady: Bool {
        if case .ready = self { return true }
        return false
    }

    public var blocker: CaptureSubmissionBlocker? {
        if case .blocked(let reason) = self { return reason }
        return nil
    }

    public var plan: CaptureCommitPlan? {
        if case .ready(let plan) = self { return plan }
        return nil
    }
}

/// Confirmed outcome of a capture commit attempt used to decide post-commit cleanup.
public enum CaptureCommitOutcome: Equatable, Sendable {
    /// Confirmed accepted by the server (`.succeeded` or `.deduplicated`).
    case delivered
    /// Confirmed persisted into `OfflineCaptureQueueStore` (`.enqueued` or `.deduplicated`).
    case queuedOffline
    /// Delivery or offline queueing failed, or submission was blocked before dispatch.
    case failed
}

/// Exact set of staged items safe to delete after a commit attempt finishes.
public struct CapturePostCommitCleanup: Equatable, Sendable {
    public let fileAttachmentIDsToRemove: Set<UUID>
    public let voiceMemoIDToCleanup: UUID?

    public init(
        fileAttachmentIDsToRemove: Set<UUID>,
        voiceMemoIDToCleanup: UUID?
    ) {
        self.fileAttachmentIDsToRemove = fileAttachmentIDsToRemove
        self.voiceMemoIDToCleanup = voiceMemoIDToCleanup
    }

    public static let keepAll = CapturePostCommitCleanup(
        fileAttachmentIDsToRemove: [],
        voiceMemoIDToCleanup: nil
    )

    public var isEmpty: Bool {
        fileAttachmentIDsToRemove.isEmpty && voiceMemoIDToCleanup == nil
    }
}

/// Foundation-only rules defining what each `CaptureDestination` can transmit,
/// blocking submissions that would silently drop staged media or input, and
/// guaranteeing post-commit cleanup deletes ONLY confirmed sent/enqueued items.
public enum CaptureDestinationPolicy {
    /// Matches real server endpoints:
    /// - `.notesClip` (`POST /api/notes/vaults/:id/clip`, `ClipUrlRequest`): URL + optional note only (no attachments).
    /// - `.dailyNote` / `.inboxNote` (`POST /api/notes/vaults/:id/capture`, `NoteCaptureRequest`): supports `attachmentIds`.
    /// - `.pocketAgent` (`POST /api/planner/chats/:id/messages`, `PlannerSendMessageRequest`): supports `attachments`.
    public static func supportsAttachments(_ destination: CaptureDestination) -> Bool {
        switch destination {
        case .notesClip:
            return false
        case .dailyNote, .inboxNote, .pocketAgent:
            return true
        }
    }

    /// Whether the destination's server request carries a dedicated `title` field.
    /// When `false`, any non-empty user title is folded into the composed text body so it
    /// is never silently dropped when switching destinations.
    public static func supportsDedicatedTitle(
        _ destination: CaptureDestination,
        isExistingChat: Bool = false
    ) -> Bool {
        switch destination {
        case .inboxNote:
            return true
        case .pocketAgent:
            return !isExistingChat
        case .dailyNote, .notesClip:
            return false
        }
    }

    /// Returns any staged attachments that `destination` cannot transmit.
    public static func unsentAttachments(
        for destination: CaptureDestination,
        stagedAttachments: [StagedCaptureAttachmentDescriptor]
    ) -> [StagedCaptureAttachmentDescriptor] {
        supportsAttachments(destination) ? [] : stagedAttachments
    }

    /// True when `destination` cannot carry currently staged attachments or an active/staged voice memo.
    public static func hasUnsentMedia(
        for destination: CaptureDestination,
        stagedAttachments: [StagedCaptureAttachmentDescriptor],
        isRecordingVoiceMemo: Bool = false
    ) -> Bool {
        guard !supportsAttachments(destination) else { return false }
        return !stagedAttachments.isEmpty || isRecordingVoiceMemo
    }

    /// Remaining file attachment slots out of `SharePayloadExtractor.maxAttachments`,
    /// reserving 1 slot whenever a voice memo is staged or actively recording.
    public static func remainingAttachmentSlots(
        stagedFileCount: Int,
        hasVoiceMemo: Bool,
        destination: CaptureDestination
    ) -> Int {
        guard supportsAttachments(destination) else { return 0 }
        let used = max(0, stagedFileCount) + (hasVoiceMemo ? 1 : 0)
        return max(0, SharePayloadExtractor.maxAttachments - used)
    }

    /// Validates all composer inputs for `destination` and builds a `CaptureCommitPlan`
    /// listing the exact staged attachment/voice-memo IDs included in the commit.
    public static func validate(_ input: CaptureSubmissionInput) -> CaptureSubmissionValidation {
        guard !input.isLocked else {
            return .blocked(.locked)
        }
        guard input.hasServerProfile else {
            return .blocked(.noServerConfigured)
        }

        let hasStagedVoiceMemo = input.stagedAttachments.contains { $0.kind == .voiceMemo }
        let extraActiveVoiceCount = (input.isRecordingVoiceMemo && !hasStagedVoiceMemo) ? 1 : 0
        let totalAttachmentCount = input.stagedAttachments.count + extraActiveVoiceCount

        let unsent = unsentAttachments(
            for: input.destination,
            stagedAttachments: input.stagedAttachments
        )
        if !supportsAttachments(input.destination) && (!unsent.isEmpty || input.isRecordingVoiceMemo) {
            return .blocked(
                .attachmentsUnsupportedByDestination(
                    destination: input.destination,
                    unsentCount: unsent.count + extraActiveVoiceCount,
                    includesVoiceMemo: hasStagedVoiceMemo || input.isRecordingVoiceMemo
                )
            )
        }

        if totalAttachmentCount > SharePayloadExtractor.maxAttachments {
            return .blocked(
                .tooManyAttachments(
                    count: totalAttachmentCount,
                    maxAllowed: SharePayloadExtractor.maxAttachments
                )
            )
        }

        for attachment in input.stagedAttachments where attachment.byteCount > SharePayloadExtractor.maxAttachmentBytes {
            return .blocked(
                .attachmentTooLarge(
                    fileName: attachment.fileName,
                    maxBytes: SharePayloadExtractor.maxAttachmentBytes
                )
            )
        }

        let trimmedURLText = input.urlText.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedURL: String?
        if !trimmedURLText.isEmpty {
            guard let validExplicit = SharePayloadExtractor.sanitizeHTTPURL(trimmedURLText) else {
                return .blocked(.invalidURLField)
            }
            resolvedURL = validExplicit
        } else {
            resolvedURL = SharePayloadExtractor.extract(texts: [input.noteText]).urlString
        }

        if input.destination.requiresVault && !input.hasVault {
            return .blocked(.missingVault)
        }

        let trimmedNote = input.noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedTitle = SharePayloadExtractor.normalizeTitle(input.titleText)
        let hasAttachments = totalAttachmentCount > 0

        switch input.destination {
        case .notesClip:
            guard let clipURL = resolvedURL else {
                return .blocked(.missingURLForClip)
            }
            let clipNote = composeClipNote(title: normalizedTitle, note: trimmedNote)
            return .ready(
                CaptureCommitPlan(
                    destination: .notesClip,
                    sentFileAttachmentIDs: [],
                    sentVoiceMemoID: nil,
                    urlString: clipURL,
                    bodyText: clipNote,
                    title: nil
                )
            )

        case .dailyNote, .inboxNote, .pocketAgent:
            let composed = composeNonClipPayload(
                destination: input.destination,
                urlString: resolvedURL,
                noteText: trimmedNote,
                title: normalizedTitle,
                isExistingChat: input.isExistingChat
            )
            let hasContent = !composed.bodyText.isEmpty || resolvedURL != nil || hasAttachments
            guard hasContent else {
                return .blocked(.emptyContent)
            }
            let sentFileIDs = Set(input.stagedAttachments.filter { $0.kind == .file }.map(\.id))
            let sentVoiceID = input.stagedAttachments.first { $0.kind == .voiceMemo }?.id
            return .ready(
                CaptureCommitPlan(
                    destination: input.destination,
                    sentFileAttachmentIDs: sentFileIDs,
                    sentVoiceMemoID: sentVoiceID,
                    urlString: resolvedURL,
                    bodyText: composed.bodyText,
                    title: composed.dedicatedTitle
                )
            )
        }
    }

    /// Computes which staged attachments/voice memos may be deleted after a commit attempt.
    ///
    /// Guarantees:
    /// - Failed or blocked attempts NEVER delete anything (`.keepAll`).
    /// - Destinations that do not support attachments NEVER delete attachments or voice memos.
    /// - Confirmed `.delivered` / `.queuedOffline` attempts delete ONLY the exact IDs included
    ///   in `plan`.
    public static func postCommitCleanup(
        for plan: CaptureCommitPlan,
        outcome: CaptureCommitOutcome
    ) -> CapturePostCommitCleanup {
        switch outcome {
        case .failed:
            return .keepAll
        case .delivered, .queuedOffline:
            guard supportsAttachments(plan.destination) else {
                return .keepAll
            }
            return CapturePostCommitCleanup(
                fileAttachmentIDsToRemove: plan.sentFileAttachmentIDs,
                voiceMemoIDToCleanup: plan.sentVoiceMemoID
            )
        }
    }

    /// Filters a list of staged attachment IDs, removing ONLY those authorized by `cleanup`.
    public static func remainingAttachmentIDs(
        from currentIDs: [UUID],
        after cleanup: CapturePostCommitCleanup
    ) -> [UUID] {
        guard !cleanup.fileAttachmentIDsToRemove.isEmpty else { return currentIDs }
        return currentIDs.filter { !cleanup.fileAttachmentIDsToRemove.contains($0) }
    }

    // MARK: - Private Composition Helpers

    private static func composeClipNote(title: String?, note: String) -> String {
        switch (title, note.isEmpty) {
        case (let title?, false):
            return "\(title)\n\n\(note)"
        case (let title?, true):
            return title
        case (nil, _):
            return note
        }
    }

    private static func composeNonClipPayload(
        destination: CaptureDestination,
        urlString: String?,
        noteText: String,
        title: String?,
        isExistingChat: Bool
    ) -> (bodyText: String, dedicatedTitle: String?) {
        let usesDedicatedTitle = supportsDedicatedTitle(destination, isExistingChat: isExistingChat)
        if usesDedicatedTitle {
            let body = SharePayloadExtractor.composeBodyText(
                urlString: urlString,
                sharedText: "",
                userNote: noteText,
                title: title
            )
            return (bodyText: body, dedicatedTitle: title)
        }

        // Daily Note and existing Pocket Agent chats do not take a separate `title` field.
        // When `urlString != nil`, `composeBodyText` formats `[Title](url)` directly;
        // when `urlString == nil` and a title was entered before switching destinations,
        // fold the title into the text body so it is never silently discarded.
        if urlString != nil {
            let body = SharePayloadExtractor.composeBodyText(
                urlString: urlString,
                sharedText: "",
                userNote: noteText,
                title: title
            )
            return (bodyText: body, dedicatedTitle: nil)
        }

        if let title {
            if noteText.isEmpty {
                return (bodyText: title, dedicatedTitle: nil)
            }
            return (bodyText: "\(title)\n\n\(noteText)", dedicatedTitle: nil)
        }

        return (bodyText: noteText, dedicatedTitle: nil)
    }
}
