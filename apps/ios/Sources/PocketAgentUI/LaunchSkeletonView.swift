#if canImport(UIKit)
import SwiftUI

/// Lightweight native launch skeleton matching PocketAgent's light palette while
/// the initial `WKWebView` document commits and paints (PA-346).
///
/// Strictly displays generic placeholder geometry and the brand mark — NEVER
/// renders stale session titles, chat messages, or terminal text (especially
/// important alongside App Lock).
public struct LaunchSkeletonView: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shimmerPhase = false

    public init() {}

    public var body: some View {
        GeometryReader { proxy in
            let isSplitLayout = horizontalSizeClass == .regular && proxy.size.width >= 760
            ZStack {
                PocketTheme.background
                    .ignoresSafeArea()

                if isSplitLayout {
                    splitLayoutSkeleton
                } else {
                    compactLayoutSkeleton
                }
            }
        }
        .onAppear {
            guard !reduceMotion else { return }
            withAnimation(.easeInOut(duration: 1.05).repeatForever(autoreverses: true)) {
                shimmerPhase = true
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading PocketAgent")
        .accessibilityIdentifier("shell.launchSkeleton")
    }

    private var pulseOpacity: Double {
        reduceMotion ? 1.0 : (shimmerPhase ? 0.55 : 0.95)
    }

    private var compactLayoutSkeleton: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                PocketAgentBrandMark(size: 32)
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(PocketTheme.elevated)
                    .frame(width: 132, height: 18)
                Spacer()
                Circle()
                    .fill(PocketTheme.elevated)
                    .frame(width: 30, height: 30)
            }
            .padding(.top, 12)

            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(PocketTheme.elevated)
                .frame(height: 38)

            VStack(spacing: 12) {
                ForEach(0..<4, id: \.self) { index in
                    skeletonCard(widthFraction: index == 1 ? 0.62 : 0.78)
                }
            }
            .opacity(pulseOpacity)

            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var splitLayoutSkeleton: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    PocketAgentBrandMark(size: 28)
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(PocketTheme.border)
                        .frame(width: 112, height: 15)
                }
                .padding(.top, 14)

                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(PocketTheme.background)
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(PocketTheme.border, lineWidth: 1)
                    )
                    .frame(height: 34)

                VStack(spacing: 10) {
                    ForEach(0..<5, id: \.self) { index in
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .fill(PocketTheme.background)
                            .frame(height: index == 0 ? 48 : 40)
                    }
                }
                .opacity(pulseOpacity)

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .frame(width: 280)
            .background(PocketTheme.elevated.ignoresSafeArea(edges: [.top, .bottom, .leading]))

            Rectangle()
                .fill(PocketTheme.border)
                .frame(width: 1)
                .ignoresSafeArea(edges: [.top, .bottom])

            VStack(spacing: 14) {
                PocketAgentBrandMark(size: 48)
                    .opacity(pulseOpacity)
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(PocketTheme.elevated)
                    .frame(width: 148, height: 12)
                    .opacity(pulseOpacity)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(PocketTheme.background)
        }
    }

    private func skeletonCard(widthFraction: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            RoundedRectangle(cornerRadius: 5, style: .continuous)
                .fill(PocketTheme.border)
                .frame(height: 14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .scaleEffect(x: widthFraction, y: 1, anchor: .leading)

            RoundedRectangle(cornerRadius: 4, style: .continuous)
                .fill(PocketTheme.border.opacity(0.65))
                .frame(width: 140, height: 11)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PocketTheme.elevated, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(PocketTheme.border, lineWidth: 0.75)
        )
    }
}
#endif
