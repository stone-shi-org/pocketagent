import Foundation
import PocketAgentCore
import SwiftUI

// MARK: - Knowledge Studio Lesson Header Strip & Vault Health Sheet (PA-459)

/// Compact Knowledge Studio header strip displayed above rendered Markdown prose
/// on lesson notes, notes with `prereqs`, and wiki notes bridging to curriculum lessons.
///
/// Includes:
/// - Current mastery badge (`L0`–`L4`), track badge, due/next-review pill
/// - 1-tap `L1`–`L4` mastery picker calling `PATCH .../learning/mastery` with `baseVersion`
/// - Clickable prerequisite chips (`✓` mastered, `◐` in progress, `○` unseen)
/// - Clickable prerequisite bridge & applied-in-wiki chips
public struct SharedNotesLessonHeaderStrip: View {
    public let context: NativeLearningNoteContext
    public let isUpdatingMastery: Bool
    public let conflictMessage: String?
    public let errorMessage: String?
    public let isLocked: Bool
    public let isOnline: Bool
    public let onSelectMastery: (Int) -> Void
    public let onNavigateNote: (String) -> Void
    public let onStartStudy: (() -> Void)?

    public init(
        context: NativeLearningNoteContext,
        isUpdatingMastery: Bool = false,
        conflictMessage: String? = nil,
        errorMessage: String? = nil,
        isLocked: Bool = false,
        isOnline: Bool = true,
        onSelectMastery: @escaping (Int) -> Void,
        onNavigateNote: @escaping (String) -> Void,
        onStartStudy: (() -> Void)? = nil
    ) {
        self.context = context
        self.isUpdatingMastery = isUpdatingMastery
        self.conflictMessage = conflictMessage
        self.errorMessage = errorMessage
        self.isLocked = isLocked
        self.isOnline = isOnline
        self.onSelectMastery = onSelectMastery
        self.onNavigateNote = onNavigateNote
        self.onStartStudy = onStartStudy
    }

    private var minTouch: CGFloat { NotesPlatform.isMac ? 26 : 44 }

    public var body: some View {
        let currentMeta = NativeMasteryLevelMeta.meta(for: context.mastery)
        VStack(alignment: .leading, spacing: 10) {
            // Top badges + optional Study trigger
            HStack(spacing: 8) {
                HStack(spacing: 4) {
                    Image(systemName: "graduationcap.fill")
                        .font(.caption2)
                    Text("\(currentMeta.badge) · \(currentMeta.label)")
                        .font(.caption.weight(.semibold))
                }
                .foregroundStyle(masteryTint(currentMeta.level))
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(masteryTint(currentMeta.level).opacity(0.14), in: Capsule())
                .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).lessonStrip.masteryBadge")

                if let track = context.trackTitle, !track.isEmpty {
                    Text(track)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(NotesPlatformColor.elevated, in: Capsule())
                }

                if context.due {
                    Text(context.overdueDays > 0 ? "\(context.overdueDays)d overdue" : "Review due")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.warn)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(NotesPlatformColor.warn.opacity(0.14), in: Capsule())
                } else if let nextReview = context.nextReview {
                    Text("Next: \(nextReview)")
                        .font(.caption2)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }

                Spacer(minLength: 4)

                if let onStartStudy {
                    Button(action: onStartStudy) {
                        Label("Study", systemImage: "rectangle.stack.fill")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 8)
                            .frame(minHeight: NotesPlatform.isMac ? 24 : 36)
                    }
                    .buttonStyle(.bordered)
                    .disabled(isLocked)
                }
            }

            // 1-tap L1-L4 Mastery Picker
            HStack(spacing: 6) {
                Text("Mastery:")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(NotesPlatformColor.textDim)
                ForEach(NativeMasteryLevelMeta.pickerLevels) { levelMeta in
                    let isSelected = context.mastery == levelMeta.level
                    Button {
                        guard !isLocked, isOnline, !isUpdatingMastery else { return }
                        NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                        onSelectMastery(levelMeta.level)
                    } label: {
                        HStack(spacing: 3) {
                            Text(levelMeta.badge)
                                .font(.caption.weight(.bold))
                            if !NotesPlatform.isMac {
                                Text(levelMeta.shortLabel)
                                    .font(.caption2)
                                    .lineLimit(1)
                            } else {
                                Text(levelMeta.shortLabel)
                                    .font(.caption2)
                                    .lineLimit(1)
                            }
                        }
                        .foregroundStyle(isSelected ? Color.white : masteryTint(levelMeta.level))
                        .padding(.horizontal, NotesPlatform.isMac ? 8 : 10)
                        .frame(minHeight: minTouch)
                        .background(
                            isSelected
                                ? masteryTint(levelMeta.level)
                                : masteryTint(levelMeta.level).opacity(0.11),
                            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                        )
                    }
                    .buttonStyle(.plain)
                    .disabled(isLocked || !isOnline || isUpdatingMastery)
                    .accessibilityLabel("Set mastery to \(levelMeta.badge) \(levelMeta.label)")
                    .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).lessonStrip.pick.\(levelMeta.badge)")
                }
                if isUpdatingMastery {
                    ProgressView().controlSize(.mini)
                }
                Spacer(minLength: 0)
            }

            if let conflict = conflictMessage {
                SharedNotesBannerCard(
                    icon: "exclamationmark.triangle.fill",
                    tint: NotesPlatformColor.warn,
                    message: "\(conflict) Reload note before updating mastery.",
                    identifier: "\(NotesPlatform.accessibilityPrefix).lessonStrip.conflict"
                )
            } else if let err = errorMessage {
                SharedNotesBannerCard(
                    icon: "exclamationmark.circle.fill",
                    tint: NotesPlatformColor.danger,
                    message: err,
                    identifier: "\(NotesPlatform.accessibilityPrefix).lessonStrip.error"
                )
            }

            // Clickable Prerequisites
            if !context.prereqs.isEmpty {
                prereqRow(label: "Prerequisites", items: context.prereqs)
            }

            // Prerequisite Bridge (wiki -> curriculum)
            let bridges = context.bridgeLessons
            if !bridges.isEmpty {
                prereqRow(label: "Prerequisite bridge", items: bridges)
            }

            // Applied in wiki
            if !context.referencingPages.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Applied in wiki")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(context.referencingPages.prefix(6)) { page in
                                Button {
                                    guard !isLocked else { return }
                                    onNavigateNote(page.path)
                                } label: {
                                    HStack(spacing: 4) {
                                        Image(systemName: "link")
                                            .font(.caption2)
                                        Text(page.title)
                                            .font(.caption.weight(.medium))
                                            .lineLimit(1)
                                    }
                                    .foregroundStyle(NotesPlatformColor.accent)
                                    .padding(.horizontal, 9)
                                    .frame(minHeight: NotesPlatform.isMac ? 24 : 36)
                                    .background(NotesPlatformColor.accent.opacity(0.10), in: Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(NotesPlatformColor.background, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(NotesPlatformColor.border, lineWidth: 1)
        )
        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).lessonHeaderStrip")
    }

    private func prereqRow(label: String, items: [StudyCardPrereq]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(NotesPlatformColor.textDim)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, prereq in
                        let indicator = prereqIndicator(prereq)
                        if let resolved = prereq.resolvedPath {
                            Button {
                                guard !isLocked else { return }
                                NotesPlatform.triggerHaptic(.selection, isLocked: isLocked)
                                onNavigateNote(resolved)
                            } label: {
                                HStack(spacing: 4) {
                                    Text(indicator.symbol)
                                        .font(.caption.weight(.bold))
                                    Text(prereq.title)
                                        .font(.caption.weight(.medium))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(indicator.tint)
                                .padding(.horizontal, 9)
                                .frame(minHeight: NotesPlatform.isMac ? 24 : 36)
                                .background(indicator.tint.opacity(0.12), in: Capsule())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).lessonStrip.prereq.\(prereq.title)")
                        } else {
                            HStack(spacing: 4) {
                                Text("○")
                                    .font(.caption)
                                Text(prereq.title)
                                    .font(.caption)
                                    .lineLimit(1)
                            }
                            .foregroundStyle(NotesPlatformColor.textDim)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(NotesPlatformColor.elevated, in: Capsule())
                        }
                    }
                }
            }
        }
    }

    private func prereqIndicator(_ prereq: StudyCardPrereq) -> (symbol: String, tint: Color) {
        guard prereq.resolvedPath != nil, let m = prereq.mastery, m > 0 else {
            return ("○", NotesPlatformColor.textDim)
        }
        if m >= 3 {
            return ("✓", NotesPlatformColor.ok)
        }
        return ("◐", NotesPlatformColor.warn)
    }

    private func masteryTint(_ level: Int) -> Color {
        switch level {
        case 4: return NotesPlatformColor.ok
        case 3: return Color.teal
        case 2: return NotesPlatformColor.accent
        case 1: return NotesPlatformColor.warn
        default: return NotesPlatformColor.textDim
        }
    }
}

// MARK: - Vault Health Sheet (`GET .../health`)

public enum SharedNotesVaultHealthTab: String, CaseIterable, Identifiable {
    case brokenLinks = "Broken Links"
    case orphans = "Orphans"
    case stale = "Stale"
    case uningestedRaw = "Raw/"

    public var id: String { rawValue }
}

/// Cross-platform Vault Health diagnostic sheet surfacing broken wikilinks, orphan notes,
/// stale notes, and uningested `raw/` sources with 1-tap navigation to every file.
public struct SharedNotesVaultHealthSheet: View {
    @ObservedObject public var tier2Store: NativeNotesTier2Store
    public let profile: ServerProfile
    public let vaultID: String
    public let vaultName: String
    public let hostID: String?
    public let isLocked: Bool
    public let onOpenNote: (String) -> Void
    public let onDismiss: () -> Void

    @State private var selectedTab: SharedNotesVaultHealthTab = .brokenLinks

    public init(
        tier2Store: NativeNotesTier2Store,
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        isLocked: Bool,
        onOpenNote: @escaping (String) -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.tier2Store = tier2Store
        self.profile = profile
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.isLocked = isLocked
        self.onOpenNote = onOpenNote
        self.onDismiss = onDismiss
    }

    private var minTouch: CGFloat { NotesPlatform.isMac ? 28 : 44 }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "heart.text.square")
                    .foregroundStyle(NotesPlatformColor.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Vault Health")
                        .font(.headline)
                        .foregroundStyle(NotesPlatformColor.text)
                    Text(vaultName)
                        .font(.caption)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                Spacer()
                Button {
                    Task {
                        await tier2Store.loadVaultHealth(profile: profile, vaultID: vaultID, hostID: hostID)
                    }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(minWidth: minTouch, minHeight: minTouch)
                }
                .buttonStyle(.plain)
                .disabled(tier2Store.isLoadingVaultHealth || isLocked)
                .accessibilityLabel("Refresh vault health")

                Button(action: onDismiss) {
                    Image(systemName: "xmark.circle.fill")
                        .font(.title3)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .frame(minWidth: minTouch, minHeight: minTouch)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close vault health")
            }

            if let err = tier2Store.vaultHealthError {
                SharedNotesBannerCard(
                    icon: "exclamationmark.circle.fill",
                    tint: NotesPlatformColor.danger,
                    message: err,
                    identifier: "\(NotesPlatform.accessibilityPrefix).vaultHealth.error"
                )
            }

            if let health = tier2Store.vaultHealth {
                // Summary counts strip
                HStack(spacing: 8) {
                    statTile("Broken", count: health.stats.unresolvedTargetCount, tint: health.stats.unresolvedTargetCount > 0 ? NotesPlatformColor.danger : NotesPlatformColor.ok)
                    statTile("Orphans", count: health.stats.orphanCount, tint: health.stats.orphanCount > 0 ? NotesPlatformColor.warn : NotesPlatformColor.ok)
                    statTile("Stale", count: health.stats.staleCount, tint: health.stats.staleCount > 0 ? NotesPlatformColor.warn : NotesPlatformColor.ok)
                    statTile("Raw/", count: health.stats.uningestedRawCount, tint: health.stats.uningestedRawCount > 0 ? NotesPlatformColor.accent : NotesPlatformColor.ok)
                }

                Picker("Section", selection: $selectedTab) {
                    ForEach(SharedNotesVaultHealthTab.allCases) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)

                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        switch selectedTab {
                        case .brokenLinks:
                            if health.unresolvedLinks.isEmpty {
                                healthyPlaceholder("No broken wikilinks found.")
                            } else {
                                ForEach(health.unresolvedLinks) { item in
                                    VStack(alignment: .leading, spacing: 6) {
                                        HStack {
                                            Text("[[\(item.target)]]")
                                                .font(.callout.monospaced().weight(.semibold))
                                                .foregroundStyle(NotesPlatformColor.danger)
                                            Spacer()
                                            Text("\(item.count) ref\(item.count == 1 ? "" : "s")")
                                                .font(.caption2)
                                                .foregroundStyle(NotesPlatformColor.textDim)
                                        }
                                        ForEach(item.sources, id: \.self) { sourcePath in
                                            fileNavRow(
                                                title: NativeNotesPathPolicy.displayTitle(for: sourcePath),
                                                subtitle: sourcePath,
                                                badge: nil
                                            ) {
                                                onDismiss()
                                                onOpenNote(sourcePath)
                                            }
                                        }
                                    }
                                    .padding(10)
                                    .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                            }

                        case .orphans:
                            if health.orphans.isEmpty {
                                healthyPlaceholder("No orphan notes found.")
                            } else {
                                ForEach(health.orphans) { item in
                                    fileNavRow(
                                        title: item.title,
                                        subtitle: item.path,
                                        badge: item.docType
                                    ) {
                                        onDismiss()
                                        onOpenNote(item.path)
                                    }
                                }
                            }

                        case .stale:
                            if health.staleNotes.isEmpty {
                                healthyPlaceholder("No stale notes older than \(health.staleDays) days.")
                            } else {
                                ForEach(health.staleNotes) { item in
                                    fileNavRow(
                                        title: item.title,
                                        subtitle: item.path,
                                        badge: "\(item.ageDays)d"
                                    ) {
                                        onDismiss()
                                        onOpenNote(item.path)
                                    }
                                }
                            }

                        case .uningestedRaw:
                            if health.uningestedRaw.isEmpty {
                                healthyPlaceholder("All raw/ sources have been ingested.")
                            } else {
                                ForEach(health.uningestedRaw) { item in
                                    fileNavRow(
                                        title: item.title,
                                        subtitle: item.path,
                                        badge: item.sourceTier
                                    ) {
                                        onDismiss()
                                        onOpenNote(item.path)
                                    }
                                }
                            }
                        }
                    }
                }
            } else if tier2Store.isLoadingVaultHealth {
                VStack(spacing: 10) {
                    ProgressView()
                    Text("Scanning vault health…")
                        .font(.subheadline)
                        .foregroundStyle(NotesPlatformColor.textDim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Spacer()
            }
        }
        .padding(16)
        .frame(minWidth: NotesPlatform.isMac ? 480 : nil, minHeight: NotesPlatform.isMac ? 420 : nil)
        .background(NotesPlatformColor.background)
        .task {
            if !isLocked {
                await tier2Store.loadVaultHealth(profile: profile, vaultID: vaultID, hostID: hostID)
            }
        }
        .onChange(of: isLocked) { _, locked in
            if locked { onDismiss() }
        }
        .accessibilityIdentifier("\(NotesPlatform.accessibilityPrefix).vaultHealthSheet")
    }

    private func statTile(_ title: String, count: Int, tint: Color) -> some View {
        VStack(spacing: 2) {
            Text("\(count)")
                .font(.headline.monospacedDigit())
                .foregroundStyle(tint)
            Text(title)
                .font(.caption2)
                .foregroundStyle(NotesPlatformColor.textDim)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
        .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }

    private func fileNavRow(
        title: String,
        subtitle: String,
        badge: String?,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .font(.caption)
                    .foregroundStyle(NotesPlatformColor.accent)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(NotesPlatformColor.text)
                        .lineLimit(1)
                    Text(subtitle)
                        .font(.caption2)
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .lineLimit(1)
                }
                Spacer()
                if let badge, !badge.isEmpty {
                    Text(badge)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(NotesPlatformColor.textDim)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(NotesPlatformColor.background, in: Capsule())
                }
                Image(systemName: "chevron.right")
                    .font(.caption2)
                    .foregroundStyle(NotesPlatformColor.textDim)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(minHeight: minTouch)
            .background(NotesPlatformColor.elevated, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func healthyPlaceholder(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "checkmark.seal.fill")
                .foregroundStyle(NotesPlatformColor.ok)
            Text(message)
                .font(.callout)
                .foregroundStyle(NotesPlatformColor.textDim)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
