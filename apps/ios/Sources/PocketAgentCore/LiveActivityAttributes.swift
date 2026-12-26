#if os(iOS) && canImport(ActivityKit) && PAID_RELEASE
import ActivityKit
import Foundation

/// Shared `ActivityAttributes` type linked by both the main `PocketAgentPaid` app
/// and `PocketAgentWidgetsExtension`.
///
/// Guarded with `#if canImport(ActivityKit) && PAID_RELEASE` so `PocketAgentCore`
/// remains strictly Foundation-only on `FreeDev`, SwiftPM, and `xtool`/`x86sim`.
/// `displayTitle` lives strictly on-device and is never sent to APNs; remote
/// push-to-update payloads carry only `LiveActivityContentState`.
@available(iOS 17.0, *)
public struct PocketAgentActivityAttributes: ActivityAttributes, Sendable {
    public typealias ContentState = LiveActivityContentState

    public let activityKind: LiveActivityKind
    public let targetID: String
    public let hostID: String?
    public let displayTitle: String
    public let deepLinkHash: String
    public let startedAtEpochSec: Int

    public init(
        activityKind: LiveActivityKind,
        targetID: String,
        hostID: String? = nil,
        displayTitle: String,
        deepLinkHash: String,
        startedAtEpochSec: Int = Int(Date().timeIntervalSince1970)
    ) {
        self.activityKind = activityKind
        self.targetID = targetID
        self.hostID = hostID
        self.displayTitle = displayTitle
        self.deepLinkHash = deepLinkHash
        self.startedAtEpochSec = max(0, startedAtEpochSec)
    }

    public init(data: LiveActivityAttributesData) {
        self.init(
            activityKind: data.activityKind,
            targetID: data.targetID,
            hostID: data.hostID,
            displayTitle: data.displayTitle,
            deepLinkHash: data.deepLinkHash,
            startedAtEpochSec: data.startedAtEpochSec
        )
    }

    public var startedDate: Date {
        Date(timeIntervalSince1970: TimeInterval(startedAtEpochSec))
    }

    public var trackingKey: String {
        LiveActivityMapper.trackingKey(kind: activityKind, targetID: targetID, hostID: hostID)
    }

    public var deepLinkURL: URL {
        LiveActivityMapper.deepLinkURL(deepLinkHash: deepLinkHash, hostID: hostID)
    }
}
#endif
