#if canImport(UIKit)
import PocketAgentCore
import SwiftUI

public extension HostColorTag {
    func swiftUIColor(isDarkSurface: Bool = false) -> Color {
        let unit = isDarkSurface ? darkSurfaceRGBUnit : rgbUnit
        return Color(red: unit.red, green: unit.green, blue: unit.blue)
    }
}

/// Subtle per-server / per-Hub-host safety color accent pill rendered on
/// navigation headers, approval cards, and terminals (PA-397).
public struct HostColorBadgePill: View {
    public let tag: HostColorTag
    public let label: String
    public let isDarkSurface: Bool
    public let compact: Bool

    public init(
        tag: HostColorTag,
        label: String,
        isDarkSurface: Bool = false,
        compact: Bool = false
    ) {
        self.tag = tag
        self.label = label
        self.isDarkSurface = isDarkSurface
        self.compact = compact
    }

    public init(
        badge: HostColorBadgeInfo,
        isDarkSurface: Bool = false,
        compact: Bool = false
    ) {
        self.tag = badge.tag
        self.label = badge.label
        self.isDarkSurface = isDarkSurface
        self.compact = compact
    }

    public var body: some View {
        let tint = tag.swiftUIColor(isDarkSurface: isDarkSurface)
        HStack(spacing: compact ? 4 : 5) {
            Circle()
                .fill(tint)
                .frame(width: compact ? 6 : 7, height: compact ? 6 : 7)
            Text(label)
                .font(compact ? .caption2.weight(.semibold) : .caption.weight(.semibold))
                .foregroundStyle(isDarkSurface ? tint : tint)
                .lineLimit(1)
        }
        .padding(.horizontal, compact ? 7 : 8)
        .padding(.vertical, compact ? 2.5 : 3.5)
        .background(
            tint.opacity(isDarkSurface ? 0.18 : 0.11),
            in: Capsule()
        )
        .overlay(
            Capsule()
                .stroke(tint.opacity(isDarkSurface ? 0.42 : 0.28), lineWidth: 0.75)
        )
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(label), \(tag.accessibilityLabel)")
        .accessibilityIdentifier("hostColorBadge.\(tag.rawValue)")
    }
}

/// Inline picker letting operators choose an optional `HostColorTag` (or None)
/// for a saved server profile in `ServerOnboardingView` (PA-397).
public struct HostColorTagPicker: View {
    @Binding public var selection: HostColorTag?

    public init(selection: Binding<HostColorTag?>) {
        self._selection = selection
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Safety Color Tag (optional)")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PocketTheme.text)
                Spacer()
                if let selection {
                    Text(selection.displayName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(selection.swiftUIColor())
                } else {
                    Text("None")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    tagChip(tag: nil, title: "None")
                    ForEach(HostColorTag.allCases) { tag in
                        tagChip(tag: tag, title: tag.displayName)
                    }
                }
                .padding(.vertical, 2)
            }

            Text("Shown as a subtle accent pill on navigation headers, approval cards, and terminals so you never act on the wrong host.")
                .font(.caption)
                .foregroundStyle(PocketTheme.textDim)
        }
    }

    private func tagChip(tag: HostColorTag?, title: String) -> some View {
        let isSelected = selection == tag
        let accentColor = tag?.swiftUIColor() ?? PocketTheme.textDim
        return Button {
            HapticsManager.shared.trigger(.selection, isLocked: false)
            selection = tag
        } label: {
            HStack(spacing: 5) {
                if let tag {
                    Circle()
                        .fill(tag.swiftUIColor())
                        .frame(width: 9, height: 9)
                } else {
                    Image(systemName: "nosign")
                        .font(.caption2)
                        .foregroundStyle(PocketTheme.textDim)
                }
                Text(title)
                    .font(.caption.weight(isSelected ? .semibold : .medium))
                    .foregroundStyle(isSelected ? accentColor : PocketTheme.text)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                isSelected
                    ? accentColor.opacity(0.14)
                    : PocketTheme.elevated,
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .stroke(
                        isSelected ? accentColor : PocketTheme.borderStrong,
                        lineWidth: isSelected ? 1.25 : 0.75
                    )
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title) safety color tag")
        .accessibilityAddTraits(isSelected ? [.isSelected] : [])
        .accessibilityIdentifier("onboarding.colorTag.\(tag?.rawValue ?? "none")")
    }
}
#endif
