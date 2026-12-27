#if canImport(UIKit)
import Combine
import LocalAuthentication
import PocketAgentCore
import SwiftUI
import UIKit

/// Native PA-224 Pending Device Approval & Active Login Sessions sheet (PA-403).
///
/// Reachable from `ServerSwitcherView`, `AttentionInboxView`, and `NativeFleetAdminView`.
/// Lets an already-signed-in iPhone/iPad approve a new iPad/Mac/browser QR or code
/// sign-in request without a desktop browser:
/// 1. Enter or paste the `XXXX-XXXX` verification code shown on the new device.
/// 2. Inspect the requesting device's label, raw User-Agent, IP, request time, and
///    live expiry countdown (`POST /api/auth/device/lookup` on the root origin).
/// 3. Explicitly confirm Approve or Deny with fresh `LAContext` biometric / passcode
///    verification before calling `POST /api/auth/device/approve` or `/deny`.
///
/// Strictly memory-only; refuses access and wipes immediately on App Lock, logout,
/// server switch, or server delete. Never auto-approves anything.
public struct NativeDeviceApprovalView: View {
    @ObservedObject public var approvalStore: NativeDeviceApprovalStore
    @ObservedObject public var appLock: AppLockManager
    public let profile: ServerProfile?
    public let onDismiss: () -> Void

    @State private var nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    @State private var isAuthenticatingBiometric = false
    @State private var biometricErrorMessage: String?
    @State private var pendingBiometricDecision: DeviceApprovalDecision?
    @State private var sessionPendingRevoke: AuthSessionSummaryDTO?

    private let countdownTimer = Timer.publish(every: 1.0, on: .main, in: .common).autoconnect()

    public init(
        approvalStore: NativeDeviceApprovalStore,
        appLock: AppLockManager,
        profile: ServerProfile?,
        onDismiss: @escaping () -> Void
    ) {
        self.approvalStore = approvalStore
        self.appLock = appLock
        self.profile = profile
        self.onDismiss = onDismiss
    }

    private var scopeLabel: String {
        profile?.kind == .hub ? "Hub" : "server"
    }

    public var body: some View {
        NavigationStack {
            Group {
                if appLock.isLocked {
                    lockedPlaceholder
                } else {
                    contentList
                }
            }
            .background(PocketTheme.elevated.ignoresSafeArea())
            .navigationTitle("Approve Device")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        guard !appLock.isLocked else { return }
                        HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                        Task {
                            await approvalStore.loadActiveSessions(profile: profile)
                        }
                    } label: {
                        if approvalStore.isLoadingSessions {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .disabled(appLock.isLocked || approvalStore.isLoadingSessions || profile == nil)
                    .accessibilityLabel("Refresh active login sessions")
                    .accessibilityIdentifier("deviceApproval.refreshButton")
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") {
                        approvalStore.clearAll()
                        onDismiss()
                    }
                    .fontWeight(.semibold)
                    .accessibilityIdentifier("deviceApproval.doneButton")
                }
            }
        }
        .preferredColorScheme(.light)
        .accessibilityIdentifier("deviceApproval.sheet")
        .onReceive(countdownTimer) { date in
            nowMs = Int64(date.timeIntervalSince1970 * 1000)
        }
        .task(id: profile?.id) {
            guard !appLock.isLocked else { return }
            appLock.refreshAvailability()
            await approvalStore.loadActiveSessions(profile: profile)
        }
        .onChange(of: appLock.isLocked) { _, locked in
            if locked {
                approvalStore.setLocked(true)
                biometricErrorMessage = nil
                pendingBiometricDecision = nil
                sessionPendingRevoke = nil
                onDismiss()
            }
        }
        .confirmationDialog(
            pendingBiometricDecision == .approve
                ? "Approve this device with \(appLock.biometryDisplayName)?"
                : "Deny this device sign-in request?",
            isPresented: Binding(
                get: { pendingBiometricDecision != nil && !appLock.isLocked },
                set: { if !$0 { pendingBiometricDecision = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let decision = pendingBiometricDecision, let req = approvalStore.pendingRequest {
                if decision == .approve {
                    Button("Confirm & Approve (\(req.userCode))") {
                        pendingBiometricDecision = nil
                        Task {
                            await performBiometricDecision(.approve)
                        }
                    }
                    .accessibilityIdentifier("deviceApproval.confirmApproveButton")
                } else {
                    Button("Confirm & Deny (\(req.userCode))", role: .destructive) {
                        pendingBiometricDecision = nil
                        Task {
                            await performBiometricDecision(.deny)
                        }
                    }
                    .accessibilityIdentifier("deviceApproval.confirmDenyButton")
                }
            }
            Button("Cancel", role: .cancel) {
                pendingBiometricDecision = nil
            }
        } message: {
            if let req = approvalStore.pendingRequest {
                if pendingBiometricDecision == .approve {
                    Text("You are about to grant \(req.deviceLabel) (\(req.ip)) a full login session on this \(scopeLabel). \(appLock.biometryDisplayName) verification is required.")
                } else {
                    Text("Reject the sign-in request from \(req.deviceLabel) (\(req.ip)). \(appLock.biometryDisplayName) verification is required.")
                }
            }
        }
        .confirmationDialog(
            "Sign out \(sessionPendingRevoke?.deviceLabel ?? "session")?",
            isPresented: Binding(
                get: { sessionPendingRevoke != nil && !appLock.isLocked },
                set: { if !$0 { sessionPendingRevoke = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let session = sessionPendingRevoke {
                Button("Sign Out Session", role: .destructive) {
                    sessionPendingRevoke = nil
                    Task {
                        await performBiometricSessionRevoke(session)
                    }
                }
                .accessibilityIdentifier("deviceApproval.confirmRevokeSessionButton")
            }
            Button("Cancel", role: .cancel) {
                sessionPendingRevoke = nil
            }
        } message: {
            if let session = sessionPendingRevoke {
                Text("Revokes session \(session.idPrefix) immediately. \(appLock.biometryDisplayName) verification is required.")
            }
        }
    }

    private var lockedPlaceholder: some View {
        VStack(spacing: 12) {
            Image(systemName: "lock.fill")
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(PocketTheme.textDim)
            Text("Unlock PocketAgent to review or approve device sign-in requests.")
                .font(.subheadline)
                .foregroundStyle(PocketTheme.textDim)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
        .accessibilityIdentifier("deviceApproval.lockedPlaceholder")
    }

    private var contentList: some View {
        List {
            if let profile {
                Section {
                    HStack(spacing: 10) {
                        Image(systemName: "person.badge.key.fill")
                            .font(.title3)
                            .foregroundStyle(PocketTheme.accent)
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(profile.name)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PocketTheme.text)
                                if let badge = HostColorTagResolver.resolveBadge(for: profile) {
                                    HostColorBadgePill(badge: badge, compact: true)
                                }
                            }
                            Text("Origin-level PA-224 device approval for this \(scopeLabel). Requires explicit review and \(appLock.biometryDisplayName) confirmation.")
                                .font(.caption)
                                .foregroundStyle(PocketTheme.textDim)
                        }
                    }
                }
            }

            if let notice = approvalStore.noticeMessage, !notice.isEmpty {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(PocketTheme.ok)
                        Text(notice)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.text)
                    }
                }
                .accessibilityIdentifier("deviceApproval.noticeBanner")
            }

            if let error = biometricErrorMessage ?? approvalStore.errorMessage, !error.isEmpty {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(PocketTheme.danger)
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(PocketTheme.danger)
                    }
                }
                .accessibilityIdentifier("deviceApproval.errorBanner")
            }

            if let pending = approvalStore.pendingRequest {
                pendingReviewSection(pending)
            } else {
                codeEntrySection
            }

            activeSessionsSection
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .accessibilityIdentifier("deviceApproval.list")
    }

    // MARK: - Step 1: Enter XXXX-XXXX Verification Code

    private var codeEntrySection: some View {
        Section {
            VStack(alignment: .leading, spacing: 12) {
                Text("On your new iPad, Mac, or browser, scan the QR code or tap \"Sign in with another device\", then enter the 8-character code shown there.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)

                HStack(spacing: 8) {
                    TextField(
                        "XXXX-XXXX",
                        text: Binding(
                            get: { approvalStore.codeInput },
                            set: { approvalStore.updateCodeInput($0) }
                        )
                    )
                    .font(.system(.title3, design: .monospaced).weight(.semibold))
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled(true)
                    .keyboardType(.asciiCapable)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(PocketTheme.background, in: RoundedRectangle(cornerRadius: 10))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10)
                            .stroke(PocketTheme.borderStrong, lineWidth: 1)
                    )
                    .accessibilityIdentifier("deviceApproval.codeField")

                    Button {
                        if let clip = UIPasteboard.general.string {
                            approvalStore.updateCodeInput(clip)
                        }
                    } label: {
                        Label("Paste", systemImage: "doc.on.clipboard")
                            .labelStyle(.iconOnly)
                            .frame(width: 40, height: 40)
                    }
                    .buttonStyle(.bordered)
                    .disabled(approvalStore.isLookingUp || appLock.isLocked)
                    .accessibilityLabel("Paste verification code")
                    .accessibilityIdentifier("deviceApproval.pasteButton")
                }

                Button {
                    biometricErrorMessage = nil
                    HapticsManager.shared.trigger(.light, isLocked: appLock.isLocked)
                    Task {
                        await approvalStore.lookup(profile: profile)
                    }
                } label: {
                    HStack {
                        Spacer()
                        if approvalStore.isLookingUp {
                            ProgressView()
                                .controlSize(.small)
                            Text("Looking up code…")
                        } else {
                            Image(systemName: "magnifyingglass")
                            Text("Review Device Request")
                        }
                        Spacer()
                    }
                    .font(.subheadline.weight(.semibold))
                    .padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .tint(PocketTheme.accent)
                .disabled(
                    appLock.isLocked
                        || approvalStore.isLookingUp
                        || profile == nil
                        || !DeviceApprovalCodeFormatter.isLookupReady(approvalStore.codeInput)
                )
                .accessibilityIdentifier("deviceApproval.lookupButton")
            }
            .padding(.vertical, 4)
        } header: {
            Text("Verification Code")
        }
    }

    // MARK: - Step 2: Review Device & Confirm with Biometrics

    private func pendingReviewSection(_ req: DeviceAuthPendingRequestDTO) -> some View {
        let expired = req.isExpired(at: nowMs)
        let remaining = req.remainingText(at: nowMs)
        let busy = approvalStore.isSubmittingDecision || isAuthenticatingBiometric

        return Section {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .center, spacing: 10) {
                    Image(systemName: deviceIcon(for: req.deviceLabel))
                        .font(.title2)
                        .foregroundStyle(expired ? PocketTheme.danger : PocketTheme.accent)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(req.deviceLabel)
                            .font(.headline)
                            .foregroundStyle(PocketTheme.text)
                        Text(req.userCode)
                            .font(.system(.title3, design: .monospaced).weight(.bold))
                            .foregroundStyle(PocketTheme.accent)
                    }
                    Spacer()
                    Text(expired ? "Expired" : "Expires in \(remaining)")
                        .font(.caption.monospacedDigit().weight(.semibold))
                        .foregroundStyle(expired ? PocketTheme.danger : PocketTheme.warn)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(
                            (expired ? PocketTheme.danger : PocketTheme.warn).opacity(0.14),
                            in: Capsule()
                        )
                        .accessibilityIdentifier("deviceApproval.expiryBadge")
                }

                Divider()

                VStack(alignment: .leading, spacing: 6) {
                    metaRow(label: "IP Address", value: req.ip, monospaced: true)
                    metaRow(label: "Requested", value: formatTimestamp(req.createdAt), monospaced: false)
                    metaRow(label: "User-Agent", value: req.userAgent ?? "Not reported", monospaced: false)
                }

                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: appLock.biometrySystemImage)
                        .foregroundStyle(PocketTheme.accent)
                        .padding(.top, 2)
                    Text("Only approve if you initiated this sign-in yourself. Approving grants a full browser cookie session on this \(scopeLabel) and requires \(appLock.biometryDisplayName) confirmation.")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
                .padding(10)
                .background(PocketTheme.accent.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))

                HStack(spacing: 10) {
                    Button {
                        biometricErrorMessage = nil
                        pendingBiometricDecision = .approve
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: appLock.biometrySystemImage)
                            Text(busy ? "Verifying…" : "Approve")
                        }
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(PocketTheme.ok)
                    .disabled(busy || expired || appLock.isLocked)
                    .accessibilityIdentifier("deviceApproval.approveButton")

                    Button(role: .destructive) {
                        biometricErrorMessage = nil
                        pendingBiometricDecision = .deny
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "xmark.shield")
                            Text("Deny")
                        }
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 6)
                    }
                    .buttonStyle(.bordered)
                    .tint(PocketTheme.danger)
                    .disabled(busy || expired || appLock.isLocked)
                    .accessibilityIdentifier("deviceApproval.denyButton")
                }

                Button("Cancel & Enter Another Code") {
                    biometricErrorMessage = nil
                    approvalStore.cancelPendingReview()
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(PocketTheme.textDim)
                .disabled(busy)
                .accessibilityIdentifier("deviceApproval.cancelReviewButton")
            }
            .padding(.vertical, 4)
        } header: {
            Text("Incoming Device Request")
        }
        .accessibilityIdentifier("deviceApproval.reviewSection")
    }

    // MARK: - Active Login Sessions (Non-Reversible Public IDs)

    private var activeSessionsSection: some View {
        Section {
            if approvalStore.isLoadingSessions && approvalStore.activeSessions.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading active sessions…")
                        .font(.caption)
                        .foregroundStyle(PocketTheme.textDim)
                }
            } else if approvalStore.activeSessions.isEmpty {
                Text("No active login sessions loaded.")
                    .font(.caption)
                    .foregroundStyle(PocketTheme.textDim)
            } else {
                ForEach(approvalStore.activeSessions) { session in
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: deviceIcon(for: session.deviceLabel))
                            .foregroundStyle(session.current ? PocketTheme.ok : PocketTheme.textDim)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(session.deviceLabel)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PocketTheme.text)
                                if session.current {
                                    Text("This device")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(PocketTheme.ok)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(PocketTheme.ok.opacity(0.14), in: Capsule())
                                }
                            }
                            Text("ID \(session.idPrefix) · Seen \(formatTimestamp(session.lastSeenAt))")
                                .font(.caption2.monospaced())
                                .foregroundStyle(PocketTheme.textDim)
                        }
                        Spacer()
                        if !session.current {
                            Button(role: .destructive) {
                                sessionPendingRevoke = session
                            } label: {
                                if approvalStore.revokingSessionIDs.contains(session.id) {
                                    ProgressView().controlSize(.small)
                                } else {
                                    Text("Sign Out")
                                        .font(.caption.weight(.semibold))
                                }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(approvalStore.revokingSessionIDs.contains(session.id) || appLock.isLocked)
                            .accessibilityIdentifier("deviceApproval.revokeSession.\(session.idPrefix)")
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        } header: {
            Text("Active Login Sessions")
        } footer: {
            Text("Session IDs are one-way SHA-256 prefixes. Raw session cookies are never exposed.")
        }
        .accessibilityIdentifier("deviceApproval.sessionsSection")
    }

    // MARK: - Biometric Confirmation (`LAContext`)

    private func performBiometricDecision(_ decision: DeviceApprovalDecision) async {
        guard !appLock.isLocked, !isAuthenticatingBiometric else { return }
        guard let req = approvalStore.pendingRequest else { return }

        let reason = decision == .approve
            ? "Confirm with \(appLock.biometryDisplayName) to approve sign-in for \(req.deviceLabel) (\(req.userCode))."
            : "Confirm with \(appLock.biometryDisplayName) to deny sign-in for \(req.deviceLabel) (\(req.userCode))."

        let authenticated = await authenticateWithDeviceOwner(reason: reason)
        guard authenticated, !appLock.isLocked else { return }

        let succeeded: Bool
        switch decision {
        case .approve:
            succeeded = await approvalStore.approvePending(
                profile: profile,
                explicitHumanAction: true,
                biometricAuthenticated: true,
                nowMs: Int64(Date().timeIntervalSince1970 * 1000)
            )
        case .deny:
            succeeded = await approvalStore.denyPending(
                profile: profile,
                explicitHumanAction: true,
                biometricAuthenticated: true,
                nowMs: Int64(Date().timeIntervalSince1970 * 1000)
            )
        }
        HapticsManager.shared.trigger(succeeded ? .success : .error, isLocked: appLock.isLocked)
    }

    private func performBiometricSessionRevoke(_ session: AuthSessionSummaryDTO) async {
        guard !appLock.isLocked, !isAuthenticatingBiometric else { return }
        let reason = "Confirm with \(appLock.biometryDisplayName) to sign out \(session.deviceLabel) (\(session.idPrefix))."
        let authenticated = await authenticateWithDeviceOwner(reason: reason)
        guard authenticated, !appLock.isLocked else { return }

        let outcome = await approvalStore.revokeSession(
            profile: profile,
            sessionPublicID: session.id,
            explicitHumanAction: true,
            biometricAuthenticated: true
        )
        HapticsManager.shared.trigger(outcome != nil ? .success : .error, isLocked: appLock.isLocked)
    }

    private func authenticateWithDeviceOwner(reason: String) async -> Bool {
        let context = LAContext()
        var err: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
            biometricErrorMessage = err?.localizedDescription
                ?? "Set up Face ID, Touch ID, or a device passcode in iOS Settings to confirm device approvals."
            return false
        }

        isAuthenticatingBiometric = true
        biometricErrorMessage = nil
        defer { isAuthenticatingBiometric = false }

        do {
            return try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
        } catch let laError as LAError {
            switch laError.code {
            case .userCancel, .systemCancel, .appCancel:
                biometricErrorMessage = "Confirmation cancelled."
            default:
                biometricErrorMessage = laError.localizedDescription
            }
            return false
        } catch {
            biometricErrorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - Formatting Helpers

    private func metaRow(label: String, value: String, monospaced: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(PocketTheme.textDim)
                .frame(width: 82, alignment: .leading)
            Text(value)
                .font(monospaced ? .caption.monospaced() : .caption)
                .foregroundStyle(PocketTheme.text)
                .textSelection(.enabled)
            Spacer(minLength: 0)
        }
    }

    private func deviceIcon(for label: String) -> String {
        let lower = label.lowercased()
        if lower.contains("ipad") { return "ipad" }
        if lower.contains("iphone") { return "iphone" }
        if lower.contains("mac") { return "laptopcomputer" }
        if lower.contains("windows") { return "pc" }
        if lower.contains("android") { return "smartphone" }
        return "display"
    }

    private func formatTimestamp(_ epochMs: Int64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(epochMs) / 1000.0)
        let formatter = DateFormatter()
        formatter.dateStyle = .short
        formatter.timeStyle = .short
        return formatter.string(from: date)
    }
}
#endif
