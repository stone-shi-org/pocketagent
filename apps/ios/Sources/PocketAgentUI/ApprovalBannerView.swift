#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

/// Spring-animated translucent glass top banner surfaced when a tool approval
/// arrives while viewing Notes, Ink, or another session (PA-348).
///
/// Privacy & security invariants:
/// - Displays **only** fixed generic copy (`"Coding Agent — Approval needed"` or
///   `"Pocket Agent — Approval needed"`) — never commands, diffs, prompts, or paths.
/// - Never auto-approves: requires an explicit human tap on **Allow**, **Deny**,
///   or **Open**, has zero timers, and stays strictly hidden & denied while App Lock
///   is active.
public struct ApprovalBannerView: View {
    public let banner: ApprovalBannerPayload
    public let additionalQueuedCount: Int
    public let colorBadge: HostColorBadgeInfo?
    public let isLocked: Bool
    public let isDarkSurface: Bool
    public let containerSize: CGSize
    public let onOpen: () -> Void
    public let onAllow: () -> Void
    public let onDeny: () -> Void
    public let onHideLocally: () -> Void

    public init(
        banner: ApprovalBannerPayload,
        additionalQueuedCount: Int = 0,
        colorBadge: HostColorBadgeInfo? = nil,
        isLocked: Bool = false,
        isDarkSurface: Bool = false,
        containerSize: CGSize = .zero,
        onOpen: @escaping () -> Void,
        onAllow: @escaping () -> Void,
        onDeny: @escaping () -> Void,
        onHideLocally: @escaping () -> Void
    ) {
        self.banner = banner
        self.additionalQueuedCount = additionalQueuedCount
        self.colorBadge = colorBadge
        self.isLocked = isLocked
        self.isDarkSurface = isDarkSurface
        self.containerSize = containerSize
        self.onOpen = onOpen
        self.onAllow = onAllow
        self.onDeny = onDeny
        self.onHideLocally = onHideLocally
    }

    private var adaptiveMaxWidth: CGFloat {
        guard containerSize.width > 0 else { return 460 }
        return CGFloat(ExternalDisplayLayout.approvalBannerMaxWidth(sceneWidth: Double(containerSize.width)))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Image(systemName: "hand.raised.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(.white)
                    .frame(width: 28, height: 28)
                    .background(PocketTheme.warn, in: Circle())
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(banner.agentKind.bannerTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(isDarkSurface ? .white : PocketTheme.text)
                            .lineLimit(1)
                        if let colorBadge {
                            HostColorBadgePill(
                                badge: colorBadge,
                                isDarkSurface: isDarkSurface,
                                compact: true
                            )
                        }
                    }

                    if additionalQueuedCount > 0 {
                        Text("+\(additionalQueuedCount) more waiting")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(isDarkSurface ? Color.white.opacity(0.72) : PocketTheme.textDim)
                    }
                }

                Spacer(minLength: 4)

                Button {
                    guard !isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onHideLocally()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(isDarkSurface ? Color.white.opacity(0.72) : PocketTheme.textDim)
                        .frame(width: 26, height: 26)
                        .background(
                            (isDarkSurface ? Color.white : Color.black).opacity(0.08),
                            in: Circle()
                        )
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.highlight, in: Circle())
                .accessibilityLabel("Dismiss banner")
                .accessibilityHint("Hides this notification banner without approving or denying.")
                .accessibilityIdentifier("approvalBanner.dismissButton")
            }

            HStack(spacing: 8) {
                Button {
                    guard !isLocked else { return }
                    HapticsManager.shared.trigger(.light, isLocked: isLocked)
                    onOpen()
                } label: {
                    Text("Open")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isDarkSurface ? .white : PocketTheme.text)
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .background(
                            (isDarkSurface ? Color.white : Color.black).opacity(0.08),
                            in: Capsule()
                        )
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Capsule())
                .accessibilityIdentifier("approvalBanner.openButton")

                Button {
                    guard !isLocked else { return }
                    HapticsManager.shared.trigger(.medium, isLocked: isLocked)
                    onDeny()
                } label: {
                    Text("Deny")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PocketTheme.danger)
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .background(
                            PocketTheme.danger.opacity(isDarkSurface ? 0.24 : 0.12),
                            in: Capsule()
                        )
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Capsule())
                .accessibilityIdentifier("approvalBanner.denyButton")

                Button {
                    guard !isLocked else { return }
                    HapticsManager.shared.trigger(.medium, isLocked: isLocked)
                    onAllow()
                } label: {
                    Text("Allow")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(maxWidth: .infinity, minHeight: 34)
                        .background(PocketTheme.accent, in: Capsule())
                }
                .buttonStyle(.plain)
                .pocketPointerEffect(.lift, in: Capsule())
                .accessibilityIdentifier("approvalBanner.allowButton")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: adaptiveMaxWidth)
        .pocketGlassSurface(
            in: RoundedRectangle(cornerRadius: 20, style: .continuous),
            interactive: true,
            isDarkSurface: isDarkSurface
        )
        .padding(.horizontal, 14)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approvalBanner.container")
    }
}
#endif
