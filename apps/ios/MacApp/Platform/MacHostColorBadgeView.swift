#if os(macOS)
import PocketAgentCore
import SwiftUI

public extension HostColorTag {
    func swiftUIColor(isDarkSurface: Bool = false) -> Color {
        let unit = isDarkSurface ? darkSurfaceRGBUnit : rgbUnit
        return Color(red: unit.red, green: unit.green, blue: unit.blue)
    }
}

/// Compact per-server / per-Hub-host safety color accent pill for macOS headers,
/// menu-bar items, approval cards, and worktree/server lists (PA-417).
public struct MacHostColorBadgePill: View {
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
                .foregroundStyle(tint)
                .lineLimit(1)
        }
        .padding(.horizontal, compact ? 7 : 8)
        .padding(.vertical, compact ? 2 : 3)
        .background(
            tint.opacity(isDarkSurface ? 0.20 : 0.12),
            in: Capsule()
        )
        .overlay(
            Capsule()
                .stroke(tint.opacity(isDarkSurface ? 0.44 : 0.30), lineWidth: 0.75)
        )
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(label), \(tag.accessibilityLabel)")
    }
}

/// Inline picker for choosing an optional `HostColorTag` (or None) on a saved server profile.
public struct MacHostColorTagPicker: View {
    @Binding public var selection: HostColorTag?
    public var title: String

    public init(selection: Binding<HostColorTag?>, title: String = "Safety Color Tag (optional)") {
        self._selection = selection
        self.title = title
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                if let selection {
                    Text(selection.displayName)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(selection.swiftUIColor())
                } else {
                    Text("None")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }

            HStack(spacing: 6) {
                chip(tag: nil, title: "None")
                ForEach(HostColorTag.allCases) { tag in
                    chip(tag: tag, title: tag.displayName)
                }
            }
        }
    }

    private func chip(tag: HostColorTag?, title: String) -> some View {
        let isSelected = selection == tag
        let accent = tag?.swiftUIColor() ?? Color.secondary
        return Button {
            selection = tag
        } label: {
            HStack(spacing: 4) {
                if let tag {
                    Circle()
                        .fill(tag.swiftUIColor())
                        .frame(width: 8, height: 8)
                } else {
                    Image(systemName: "nosign")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Text(title)
                    .font(.caption2.weight(isSelected ? .semibold : .regular))
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                isSelected ? accent.opacity(0.16) : Color.secondary.opacity(0.08),
                in: Capsule()
            )
            .overlay(
                Capsule()
                    .stroke(isSelected ? accent : Color.clear, lineWidth: 1)
            )
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title) host color tag")
    }
}
#endif
