import Foundation

// MARK: - Native Chat Parity Models: Effort/Thinking PATCH, Resume, Questions, Export & Scroll (PA-439)
//
// Foundation-only (`PocketAgentCore`, reusable across macOS, iOS, and iPadOS).

// MARK: - Nullable JSON Patch Encoding (for `PATCH /api/planner/chats/:id` & `POST /api/sessions`)

/// Distinguishes omitted JSON keys (`.unchanged`), explicit JSON `null` (`.null`),
/// and a concrete value (`.value(T)`). Required so resetting `effort` to Default
/// serializes `"effort": null` rather than omitting the field.
public enum NativeNullablePatchValue<T: Equatable & Hashable & Sendable>: Equatable, Hashable, Sendable {
    case unchanged
    case null
    case value(T)
}

/// Request payload for `PATCH [/h/<hostId>]/api/planner/chats/:id` (`UpdatePlannerChatRequest`).
public struct NativePlannerChatSettingsPatch: Encodable, Equatable, Sendable {
    public let modelID: String?
    public let effort: NativeNullablePatchValue<String>
    public let thinking: Bool?

    public init(
        modelID: String? = nil,
        effort: NativeNullablePatchValue<String> = .unchanged,
        thinking: Bool? = nil
    ) {
        self.modelID = modelID
        self.effort = effort
        self.thinking = thinking
    }

    private enum CodingKeys: String, CodingKey {
        case modelId
        case effort
        case thinking
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        if let modelID, !modelID.isEmpty {
            try container.encode(modelID, forKey: .modelId)
        }
        switch effort {
        case .unchanged:
            break
        case .null:
            try container.encodeNil(forKey: .effort)
        case .value(let level):
            try container.encode(level, forKey: .effort)
        }
        if let thinking {
            try container.encode(thinking, forKey: .thinking)
        }
    }
}

// MARK: - Planner Models & Providers Mapper (mirrors `apps/web/src/agent/planner-models.ts`)

public struct NativePlannerProviderCatalogItem: Equatable, Hashable, Sendable {
    public let id: String
    public let label: String
    public let sortOrder: Int
    public let createdAt: Int64

    public init(id: String, label: String, sortOrder: Int = 0, createdAt: Int64 = 0) {
        self.id = id
        self.label = label
        self.sortOrder = sortOrder
        self.createdAt = createdAt
    }

    public static func parse(dictionary raw: [String: Any]) -> NativePlannerProviderCatalogItem? {
        guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
        let label = (raw["label"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
        let sortOrder = (raw["sortOrder"] as? Int) ?? (raw["sortOrder"] as? NSNumber)?.intValue ?? 0
        let createdAt = (raw["createdAt"] as? Int64) ?? (raw["createdAt"] as? NSNumber)?.int64Value ?? 0
        return NativePlannerProviderCatalogItem(id: id, label: label, sortOrder: sortOrder, createdAt: createdAt)
    }
}

public struct NativePlannerModelCatalogItem: Equatable, Hashable, Sendable {
    public let id: String
    public let providerID: String?
    public let modelID: String
    public let label: String
    public let supportsEffort: Bool
    public let capabilities: [String]
    public let sortOrder: Int
    public let createdAt: Int64

    public init(
        id: String,
        providerID: String? = nil,
        modelID: String,
        label: String,
        supportsEffort: Bool = true,
        capabilities: [String] = ["chat"],
        sortOrder: Int = 0,
        createdAt: Int64 = 0
    ) {
        self.id = id
        self.providerID = providerID
        self.modelID = modelID
        self.label = label
        self.supportsEffort = supportsEffort
        self.capabilities = capabilities
        self.sortOrder = sortOrder
        self.createdAt = createdAt
    }

    public func hasCapability(_ cap: String) -> Bool {
        if capabilities.isEmpty {
            return cap == "chat"
        }
        return capabilities.contains(cap)
    }

    public static func parse(dictionary raw: [String: Any]) -> NativePlannerModelCatalogItem? {
        guard let id = raw["id"] as? String, !id.isEmpty,
              let modelID = raw["modelId"] as? String, !modelID.isEmpty else {
            return nil
        }
        let label = (raw["label"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? modelID
        let providerID = (raw["providerId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let supportsEffort = (raw["supportsEffort"] as? Bool) ?? true
        let capabilities = (raw["capabilities"] as? [String]) ?? ["chat"]
        let sortOrder = (raw["sortOrder"] as? Int) ?? (raw["sortOrder"] as? NSNumber)?.intValue ?? 0
        let createdAt = (raw["createdAt"] as? Int64) ?? (raw["createdAt"] as? NSNumber)?.int64Value ?? 0
        return NativePlannerModelCatalogItem(
            id: id,
            providerID: providerID,
            modelID: modelID,
            label: label,
            supportsEffort: supportsEffort,
            capabilities: capabilities,
            sortOrder: sortOrder,
            createdAt: createdAt
        )
    }
}

public enum NativePlannerModelMapper {
    public static let defaultPlannerEffortLevels: [String] = ["low", "medium", "high", "xhigh"]

    /// Converts `PlannerModel` + `PlannerProvider` rows into grouped `NativeChatModelInfo`
    /// entries matching `toPlannerModelInfos` in `apps/web/src/agent/planner-models.ts`.
    public static func toModelInfos(
        models: [NativePlannerModelCatalogItem],
        providers: [NativePlannerProviderCatalogItem] = [],
        includeImageModels: Bool = false
    ) -> [NativeChatModelInfo] {
        let eligible = models.filter { m in
            if m.hasCapability("chat") { return true }
            return includeImageModels && m.hasCapability("image")
        }

        let sortedProviders = providers.sorted {
            if $0.sortOrder != $1.sortOrder { return $0.sortOrder < $1.sortOrder }
            return $0.createdAt < $1.createdAt
        }

        var assigned: Set<String> = []
        var out: [NativeChatModelInfo] = []

        func appendGroup(providerLabel: String?, items: [NativePlannerModelCatalogItem]) {
            let sorted = items.sorted {
                if $0.sortOrder != $1.sortOrder { return $0.sortOrder < $1.sortOrder }
                return $0.createdAt < $1.createdAt
            }
            for m in sorted {
                let imageOnly = m.hasCapability("image") && !m.hasCapability("chat")
                let suffix = imageOnly ? " · Direct image" : ""
                let desc = providerLabel.map { "\($0) · \(m.modelID)\(suffix)" } ?? "\(m.modelID)\(suffix)"
                out.append(NativeChatModelInfo(
                    value: m.id,
                    resolvedModel: m.modelID,
                    displayName: m.label,
                    description: desc,
                    group: providerLabel,
                    supportsEffort: imageOnly ? false : m.supportsEffort,
                    supportedEffortLevels: (imageOnly || !m.supportsEffort) ? [] : defaultPlannerEffortLevels,
                    imageOnly: imageOnly
                ))
            }
        }

        for provider in sortedProviders {
            let matching = eligible.filter { $0.providerID == provider.id }
            guard !matching.isEmpty else { continue }
            for m in matching { assigned.insert(m.id) }
            appendGroup(providerLabel: provider.label, items: matching)
        }

        let remaining = eligible.filter { !assigned.contains($0.id) }
        if !remaining.isEmpty {
            appendGroup(providerLabel: sortedProviders.isEmpty ? nil : "Default", items: remaining)
        }

        return out
    }
}

// MARK: - Coding Agent Catalog & Stopped-Session Resume Model Resolution (mirrors `resume-model.ts`)

/// Lightweight agent catalog entry parsed from `GET [/h/<hostId>]/api/agents`.
public struct NativeResumeAgentInfo: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let available: Bool
    public let staticModels: [NativeChatModelInfo]
    public let cachedModels: [NativeChatModelInfo]
    public let defaultModel: String?
    public let defaultEffort: String?
    public let supportsSkipPermissions: Bool
    public let providerDisclosure: String?
    public let approvalDisclosure: String?

    public init(
        id: String,
        displayName: String,
        available: Bool = true,
        staticModels: [NativeChatModelInfo] = [],
        cachedModels: [NativeChatModelInfo] = [],
        defaultModel: String? = nil,
        defaultEffort: String? = nil,
        supportsSkipPermissions: Bool = false,
        providerDisclosure: String? = nil,
        approvalDisclosure: String? = nil
    ) {
        self.id = id
        self.displayName = displayName
        self.available = available
        self.staticModels = staticModels
        self.cachedModels = cachedModels
        self.defaultModel = defaultModel
        self.defaultEffort = defaultEffort
        self.supportsSkipPermissions = supportsSkipPermissions
        self.providerDisclosure = providerDisclosure
        self.approvalDisclosure = approvalDisclosure
    }

    public var preferredModels: [NativeChatModelInfo] {
        staticModels.isEmpty ? cachedModels : staticModels
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeResumeAgentInfo? {
        guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
        let displayName = (raw["displayName"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
        let available = (raw["available"] as? Bool) ?? true
        let staticRaw = raw["staticModels"] as? [[String: Any]] ?? []
        let cachedRaw = raw["cachedModels"] as? [[String: Any]] ?? []
        let defaultModel = (raw["defaultModel"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let defaultEffort = (raw["defaultEffort"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let supportsSkip = (raw["supportsSkipPermissions"] as? Bool) ?? false
        let providerDisclosure = (raw["providerDisclosure"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let approvalDisclosure = (raw["approvalDisclosure"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        return NativeResumeAgentInfo(
            id: id,
            displayName: displayName,
            available: available,
            staticModels: staticRaw.compactMap(NativeChatModelInfo.parse(dictionary:)),
            cachedModels: cachedRaw.compactMap(NativeChatModelInfo.parse(dictionary:)),
            defaultModel: defaultModel,
            defaultEffort: defaultEffort,
            supportsSkipPermissions: supportsSkip,
            providerDisclosure: providerDisclosure,
            approvalDisclosure: approvalDisclosure
        )
    }

    public static func parseList(data: Data) -> [NativeResumeAgentInfo] {
        guard let raw = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
              let agents = raw["agents"] as? [[String: Any]] else {
            return []
        }
        return agents.compactMap(Self.parse(dictionary:))
    }
}

public struct NativeEffectiveResumeModelState: Equatable, Sendable {
    public let models: [NativeChatModelInfo]
    public let model: String?
    public let effort: String?
    public let resumeModelForRequest: String?
    public let resumeEffortForRequest: NativeNullablePatchValue<String>

    public init(
        models: [NativeChatModelInfo],
        model: String?,
        effort: String?,
        resumeModelForRequest: String?,
        resumeEffortForRequest: NativeNullablePatchValue<String>
    ) {
        self.models = models
        self.model = model
        self.effort = effort
        self.resumeModelForRequest = resumeModelForRequest
        self.resumeEffortForRequest = resumeEffortForRequest
    }
}

/// Pure resolver mirroring `resolveResumeModelState` in `apps/web/src/agent/resume-model.ts`.
public enum NativeResumeModelResolver {
    public static func clampEffort(
        _ effort: String?,
        modelInfo: NativeChatModelInfo?
    ) -> String? {
        guard let modelInfo, modelInfo.supportsEffort else { return nil }
        guard let raw = effort?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        if raw.lowercased() == "off" { return "off" }
        if modelInfo.supportedEffortLevels.isEmpty || modelInfo.supportedEffortLevels.contains(raw) {
            return raw
        }
        return nil
    }

    public static func resolve(
        alive: Bool,
        canResume: Bool,
        sessionAgent: String?,
        resumeModelOverride: String?,
        resumeEffortOverride: NativeNullablePatchValue<String>,
        agents: [NativeResumeAgentInfo],
        transcriptModels: [NativeChatModelInfo],
        transcriptModel: String?,
        transcriptEffort: String?
    ) -> NativeEffectiveResumeModelState {
        if alive || !canResume {
            let effortPatch: NativeNullablePatchValue<String> = transcriptEffort.map { .value($0) } ?? .unchanged
            return NativeEffectiveResumeModelState(
                models: transcriptModels,
                model: transcriptModel,
                effort: transcriptEffort,
                resumeModelForRequest: transcriptModel,
                resumeEffortForRequest: effortPatch
            )
        }

        let currentAgent = sessionAgent.flatMap { id in agents.first(where: { $0.id == id }) }
        let models: [NativeChatModelInfo]
        if let currentAgent, !currentAgent.staticModels.isEmpty {
            models = currentAgent.staticModels
        } else if !transcriptModels.isEmpty {
            models = transcriptModels
        } else {
            models = currentAgent?.preferredModels ?? []
        }

        let candidateModel = resumeModelOverride ?? transcriptModel
        let validModel: String?
        if let candidateModel,
           (currentAgent?.staticModels.isEmpty != false
            || NativeChatHeaderFormatter.findMatchingModel(models: models, modelID: candidateModel) != nil) {
            validModel = candidateModel
        } else if let currentAgent, !currentAgent.staticModels.isEmpty {
            validModel = NativeChatHeaderFormatter.resolveCurrentModel(models: models, modelID: currentAgent.defaultModel)?.value
                ?? currentAgent.defaultModel
        } else {
            validModel = candidateModel ?? currentAgent?.defaultModel
        }

        let modelInfo = NativeChatHeaderFormatter.resolveCurrentModel(models: models, modelID: validModel)

        let rawEffort: String?
        let hasOverride: Bool
        switch resumeEffortOverride {
        case .unchanged:
            rawEffort = transcriptEffort ?? currentAgent?.defaultEffort
            hasOverride = false
        case .null:
            rawEffort = nil
            hasOverride = true
        case .value(let level):
            rawEffort = level
            hasOverride = true
        }

        let clampedEffort = modelInfo != nil ? clampEffort(rawEffort, modelInfo: modelInfo) : rawEffort
        let requestEffort: NativeNullablePatchValue<String>
        if hasOverride {
            requestEffort = clampedEffort.map { .value($0) } ?? .null
        } else if let clampedEffort {
            requestEffort = .value(clampedEffort)
        } else {
            requestEffort = .unchanged
        }

        return NativeEffectiveResumeModelState(
            models: models,
            model: validModel,
            effort: clampedEffort,
            resumeModelForRequest: validModel,
            resumeEffortForRequest: requestEffort
        )
    }
}

// MARK: - Conversation Metadata & Finished-Chat Resume Policy (PA-439)

/// Metadata parsed from `GET [/h/<hostId>]/api/conversations/:id/history` (`conversation` object).
public struct NativeChatConversationMetadata: Equatable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let cwd: String
    public let workspaceLabel: String
    public let gitBranch: String?

    public init(
        id: String,
        title: String,
        cwd: String,
        workspaceLabel: String = "",
        gitBranch: String? = nil
    ) {
        self.id = id
        self.title = title
        self.cwd = cwd
        self.workspaceLabel = workspaceLabel
        self.gitBranch = gitBranch
    }

    public static func parse(dictionary raw: [String: Any]) -> NativeChatConversationMetadata? {
        guard let id = raw["id"] as? String, !id.isEmpty,
              let cwd = raw["cwd"] as? String, !cwd.isEmpty else {
            return nil
        }
        let title = (raw["title"] as? String) ?? ""
        let workspaceLabel = (raw["workspaceLabel"] as? String) ?? ""
        let gitBranch = (raw["gitBranch"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        return NativeChatConversationMetadata(
            id: id,
            title: title,
            cwd: cwd,
            workspaceLabel: workspaceLabel,
            gitBranch: gitBranch
        )
    }
}

/// Everything needed to continue an ended coding session or saved `.conversation`
/// via `POST [/h/<hostId>]/api/sessions`.
public struct NativeChatResumeDescriptor: Equatable, Hashable, Sendable {
    public let agent: String
    public let agentDisplayName: String
    public let cwd: String
    public let resumeAgentSessionID: String
    public let title: String?
    /// Strictly mirrors the original session's own `skipPermissionsEnabled` setting
    /// (and is ALWAYS `false` for `.conversation`). Never enabled unless the ended
    /// session already had it enabled.
    public let skipPermissions: Bool
    public let hostID: String?
    public let isConversation: Bool

    public init(
        agent: String,
        agentDisplayName: String,
        cwd: String,
        resumeAgentSessionID: String,
        title: String?,
        skipPermissions: Bool,
        hostID: String?,
        isConversation: Bool
    ) {
        self.agent = agent
        self.agentDisplayName = agentDisplayName
        self.cwd = cwd
        self.resumeAgentSessionID = resumeAgentSessionID
        self.title = title
        self.skipPermissions = skipPermissions
        self.hostID = hostID
        self.isConversation = isConversation
    }
}

public enum NativeChatResumeState: Equatable, Sendable {
    case live
    case bootResuming(reason: String?)
    case loadingMetadata
    case canResume(NativeChatResumeDescriptor)
    case cannotResume(reason: String)

    public var isResumable: Bool {
        if case .canResume = self { return true }
        return false
    }

    public var descriptor: NativeChatResumeDescriptor? {
        if case .canResume(let desc) = self { return desc }
        return nil
    }
}

/// Wire body for resuming a finished session via `POST [/h/<hostId>]/api/sessions`
/// (exact parity with `continueFinishedSession` in `AgentPane.tsx` and `start` in `ChatPreviewPane.tsx`).
public struct NativeResumeSessionRequestPayload: Encodable, Equatable, Sendable {
    public let agent: String
    public let cwd: String
    public let cols: Int
    public let rows: Int
    public let title: String?
    public let transport: String
    public let resumeAgentSessionId: String
    public let forkSession: Bool
    public let skipPermissions: Bool
    public let model: String?
    public let effort: NativeNullablePatchValue<String>

    public init(
        agent: String,
        cwd: String,
        cols: Int = 80,
        rows: Int = 24,
        title: String? = nil,
        transport: String = "structured",
        resumeAgentSessionId: String,
        forkSession: Bool = false,
        skipPermissions: Bool = false,
        model: String? = nil,
        effort: NativeNullablePatchValue<String> = .unchanged
    ) {
        self.agent = agent
        self.cwd = cwd
        self.cols = cols
        self.rows = rows
        self.title = title
        self.transport = transport
        self.resumeAgentSessionId = resumeAgentSessionId
        self.forkSession = forkSession
        self.skipPermissions = skipPermissions
        self.model = model
        self.effort = effort
    }

    private enum CodingKeys: String, CodingKey {
        case agent
        case cwd
        case cols
        case rows
        case title
        case transport
        case resumeAgentSessionId
        case forkSession
        case skipPermissions
        case model
        case effort
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(agent, forKey: .agent)
        try container.encode(cwd, forKey: .cwd)
        try container.encode(cols, forKey: .cols)
        try container.encode(rows, forKey: .rows)
        if let title, !title.isEmpty {
            try container.encode(title, forKey: .title)
        }
        try container.encode(transport, forKey: .transport)
        try container.encode(resumeAgentSessionId, forKey: .resumeAgentSessionId)
        try container.encode(forkSession, forKey: .forkSession)
        try container.encode(skipPermissions, forKey: .skipPermissions)
        if let model, !model.isEmpty {
            try container.encode(model, forKey: .model)
        }
        switch effort {
        case .unchanged:
            break
        case .null:
            try container.encodeNil(forKey: .effort)
        case .value(let level):
            try container.encode(level, forKey: .effort)
        }
    }
}

/// Synchronous single-flight guard preventing a double send from creating two sessions.
public struct NativeResumeSingleFlightGuard: Equatable, Sendable {
    public private(set) var isInFlight: Bool = false

    public init() {}

    @discardableResult
    public mutating func tryBegin() -> Bool {
        guard !isInFlight else { return false }
        isInFlight = true
        return true
    }

    public mutating func finish() {
        isInFlight = false
    }
}

public enum NativeChatResumePolicy {
    /// Clamps a session title to 128 characters, matching `clampTitle` in `packages/protocol/src/session.ts`.
    public static func clampTitle(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let collapsed = raw
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard !collapsed.isEmpty else { return nil }
        if collapsed.count <= NativeSessionLauncherLimits.maxTitleLength {
            return collapsed
        }
        return String(collapsed.prefix(NativeSessionLauncherLimits.maxTitleLength))
    }

    /// Resolves whether the current chat target is live, boot-resuming, resumable,
    /// still loading metadata, or cannot be resumed (with an explicit user-facing reason).
    public static func resolveState(
        target: FastPathTargetSelection?,
        sessionIsLive: Bool,
        sessionMetadata: NativeChatSessionMetadata?,
        conversationMetadata: NativeChatConversationMetadata?,
        transcriptAgentSessionID: String?,
        transcriptCwd: String?,
        isLoadingHistory: Bool,
        hasLoadedMetadata: Bool
    ) -> NativeChatResumeState {
        guard let target else {
            return .cannotResume(reason: "No session selected.")
        }

        switch target {
        case .plannerChat:
            return .live

        case .codingSession(_, let hostID, let targetTitle, let fallbackAgentDisplay, let targetCwd, _, let fallbackSkip):
            if sessionMetadata?.resuming == true {
                return .bootResuming(reason: sessionMetadata?.resumingReason)
            }
            if sessionIsLive {
                return .live
            }
            if isLoadingHistory || (!hasLoadedMetadata && sessionMetadata == nil) {
                return .loadingMetadata
            }

            let resolvedAgentSessionID = nonEmpty(sessionMetadata?.agentSessionId)
                ?? nonEmpty(transcriptAgentSessionID)
            guard let agentSessionID = resolvedAgentSessionID else {
                return .cannotResume(
                    reason: "Cannot resume — this session ended before the agent recorded a conversation ID."
                )
            }
            guard let agent = nonEmpty(sessionMetadata?.agent) else {
                return .cannotResume(
                    reason: "Cannot resume — session agent details could not be loaded."
                )
            }
            guard let cwd = nonEmpty(sessionMetadata?.cwd) ?? nonEmpty(transcriptCwd) ?? nonEmpty(targetCwd) else {
                return .cannotResume(
                    reason: "Cannot resume — this session has no working folder."
                )
            }
            if sessionMetadata?.transport == "terminal" {
                return .cannotResume(
                    reason: "Cannot resume — terminal sessions cannot be continued in structured chat."
                )
            }

            // Approval invariant: carry over the session's own setting strictly — never turn it on
            // if the session did not have it.
            let carrySkipPermissions = sessionMetadata?.skipPermissionsEnabled ?? fallbackSkip
            let title = clampTitle(nonEmpty(sessionMetadata?.title) ?? nonEmpty(targetTitle))
            let agentDisplay = nonEmpty(sessionMetadata?.agentDisplayName) ?? fallbackAgentDisplay

            return .canResume(NativeChatResumeDescriptor(
                agent: agent,
                agentDisplayName: agentDisplay,
                cwd: cwd,
                resumeAgentSessionID: agentSessionID,
                title: title,
                skipPermissions: carrySkipPermissions,
                hostID: hostID,
                isConversation: false
            ))

        case .conversation(let conversationID, let hostID, let targetTitle, let agentDisplayName, let targetCwd):
            if isLoadingHistory && conversationMetadata == nil {
                return .loadingMetadata
            }
            guard let cwd = nonEmpty(conversationMetadata?.cwd) ?? nonEmpty(transcriptCwd) ?? nonEmpty(targetCwd) else {
                if !hasLoadedMetadata {
                    return .loadingMetadata
                }
                return .cannotResume(
                    reason: "Cannot resume — this conversation's working folder is unavailable."
                )
            }
            // Mirrors `ChatPreviewPane.tsx`: discovered disk transcripts belong to Claude Code
            // (`agent: 'claude'`) and NEVER enable skipPermissions automatically.
            let title = clampTitle(nonEmpty(conversationMetadata?.title) ?? nonEmpty(targetTitle))
            return .canResume(NativeChatResumeDescriptor(
                agent: "claude",
                agentDisplayName: nonEmpty(agentDisplayName) ?? "Claude Code",
                cwd: cwd,
                resumeAgentSessionID: conversationID,
                title: title,
                skipPermissions: false,
                hostID: hostID,
                isConversation: true
            ))

        case .notesVault, .docWorkspace, .terminalSession:
            return .cannotResume(reason: "This view does not support chat continuation.")
        }
    }

    /// Builds the exact `POST [/h/<hostId>]/api/sessions` resume payload.
    public static func buildRequestPayload(
        descriptor: NativeChatResumeDescriptor,
        model: String? = nil,
        effort: NativeNullablePatchValue<String> = .unchanged
    ) -> NativeResumeSessionRequestPayload {
        NativeResumeSessionRequestPayload(
            agent: descriptor.agent,
            cwd: descriptor.cwd,
            cols: 80,
            rows: 24,
            title: clampTitle(descriptor.title),
            transport: "structured",
            resumeAgentSessionId: descriptor.resumeAgentSessionID,
            forkSession: false,
            skipPermissions: descriptor.skipPermissions,
            model: nonEmpty(model),
            effort: effort
        )
    }

    private static func nonEmpty(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

// MARK: - Native Multiple-Choice Questions (`AskUserQuestion`, Part 6)

public struct NativeChatQuestionOption: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { label }
    public let label: String
    public let description: String
    public let preview: String?

    public init(label: String, description: String = "", preview: String? = nil) {
        self.label = label
        self.description = description
        self.preview = preview
    }
}

public struct NativeChatQuestionItem: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { "\(header):\(question)" }
    public let question: String
    public let header: String
    public let options: [NativeChatQuestionOption]
    public let multiSelect: Bool

    public init(
        question: String,
        header: String = "",
        options: [NativeChatQuestionOption],
        multiSelect: Bool = false
    ) {
        self.question = question
        self.header = header
        self.options = options
        self.multiSelect = multiSelect
    }

    public static func parseList(from rawArray: [[String: Any]]?) -> [NativeChatQuestionItem] {
        guard let rawArray, !rawArray.isEmpty else { return [] }
        return rawArray.compactMap { dict in
            guard let question = dict["question"] as? String, !question.isEmpty else { return nil }
            let header = (dict["header"] as? String) ?? ""
            let multiSelect = (dict["multiSelect"] as? Bool) ?? false
            let rawOpts = dict["options"] as? [[String: Any]] ?? []
            let options = rawOpts.compactMap { opt -> NativeChatQuestionOption? in
                guard let label = opt["label"] as? String, !label.isEmpty else { return nil }
                let desc = (opt["description"] as? String) ?? ""
                let preview = opt["preview"] as? String
                return NativeChatQuestionOption(label: label, description: desc, preview: preview)
            }
            return NativeChatQuestionItem(
                question: question,
                header: header,
                options: options,
                multiSelect: multiSelect
            )
        }
    }
}

/// Human's answer to an `AskUserQuestion` permission request (`AskUserQuestionAnswer` in protocol).
public struct NativeChatQuestionAnswer: Equatable, Hashable, Sendable {
    public let answers: [String: String]
    public let response: String?

    public init(answers: [String: String], response: String? = nil) {
        self.answers = answers
        if let response {
            let trimmed = response.trimmingCharacters(in: .whitespacesAndNewlines)
            self.response = trimmed.isEmpty ? nil : String(trimmed.prefix(4000))
        } else {
            self.response = nil
        }
    }

    public func wireDictionary() -> [String: Any] {
        var dict: [String: Any] = ["answers": answers]
        if let response, !response.isEmpty {
            dict["response"] = response
        }
        return dict
    }

    /// Builds a validated answer from per-question selected labels and optional custom "Other" text
    /// (mirrors `QuestionForm` in `apps/web/src/components/ApprovalSheet.tsx`).
    /// Returns `nil` unless every question has at least one selected option or non-empty custom text.
    public static func buildValidated(
        questions: [NativeChatQuestionItem],
        selectedByIndex: [Int: [String]],
        customTextByIndex: [Int: String]
    ) -> NativeChatQuestionAnswer? {
        guard !questions.isEmpty else { return nil }
        var answers: [String: String] = [:]
        for (index, item) in questions.enumerated() {
            let custom = customTextByIndex[index]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let picks = selectedByIndex[index] ?? []
            if !custom.isEmpty {
                answers[item.question] = String(custom.prefix(4000))
            } else if !picks.isEmpty {
                answers[item.question] = picks.joined(separator: ", ")
            } else {
                return nil
            }
        }
        return NativeChatQuestionAnswer(answers: answers)
    }
}

// MARK: - Compaction Detail & Latest Button Scroll Policy (PA-439)

/// Preserves the full compaction summary text and reason for collapsible display in the transcript.
public struct NativeChatCompactionDetail: Equatable, Hashable, Sendable {
    public let summary: String
    public let tokensBefore: Int
    public let tokensAfter: Int
    public let reason: String

    public init(summary: String, tokensBefore: Int, tokensAfter: Int, reason: String = "threshold") {
        self.summary = summary
        self.tokensBefore = tokensBefore
        self.tokensAfter = tokensAfter
        self.reason = reason
    }

    public var headlineText: String {
        let why: String
        switch reason {
        case "manual": why = "on request"
        case "overflow": why = "after the model ran out of room"
        default: why = "to fit the context window"
        }
        return "Earlier conversation summarized \(why) (\(tokensBefore) → \(tokensAfter) tokens)"
    }
}

/// Pure scroll policy for the floating "Latest" jump-to-bottom button (Part 1).
public enum NativeChatLatestScrollPolicy {
    public static let bottomPinTolerancePoints: Double = 28
    public static let minimumScrollableOffsetPoints: Double = 4

    public static func isPinnedToBottom(
        documentHeight: Double,
        viewportHeight: Double,
        distanceFromBottom: Double
    ) -> Bool {
        guard documentHeight.isFinite, viewportHeight.isFinite, distanceFromBottom.isFinite else {
            return true
        }
        let maxOffset = max(0, documentHeight - viewportHeight)
        if maxOffset <= minimumScrollableOffsetPoints {
            return true
        }
        return distanceFromBottom <= bottomPinTolerancePoints
    }

    public static func shouldShowLatestButton(
        isPinnedToBottom: Bool,
        hasTimelineContent: Bool,
        isLocked: Bool
    ) -> Bool {
        !isLocked && hasTimelineContent && !isPinnedToBottom
    }
}

/// Reason a bounded settle-to-bottom window was started on a native chat transcript.
public enum NativeChatBottomSettleReason: Equatable, Hashable, Sendable {
    case userJumpToBottom
    case initialOpen
}

/// Decision returned by `NativeChatBottomSettleState.evaluateTimerCheck`.
public enum NativeChatBottomSettleTimerDecision: Equatable, Sendable {
    case inactive
    case wait(delaySeconds: TimeInterval)
    case reapply(delaySeconds: TimeInterval)
    case expired
}

/// Pure bounded settle-to-bottom state machine shared by iOS (`UIScrollView`),
/// macOS (`NSScrollView`), and Android (`LazyColumn`) chat transcripts (`PA-466`).
///
/// Variable-height lazy rows, async images, and Mermaid/KaTeX diagrams can expand
/// `contentSize.height` right after jumping to the bottom. Keeping a short,
/// bounded window (~0.75 s) re-applies `maxY` on growth until `distanceFromBottom <= 2 pt`
/// or the deadline expires, while cancelling immediately on user touch/drag so the
/// app never fights manual scrolling.
public struct NativeChatBottomSettleState: Equatable, Sendable {
    public static let defaultWindowSeconds: TimeInterval = 0.75
    public static let defaultInitialAnimationGuardSeconds: TimeInterval = 0.35
    public static let bottomConvergenceTolerancePoints: Double = 2.0
    public static let contentGrowthEpsilonPoints: Double = 0.5
    public static let timerPollIntervalSeconds: TimeInterval = 0.08

    public private(set) var reason: NativeChatBottomSettleReason?
    public private(set) var startedAt: TimeInterval = 0
    public private(set) var deadline: TimeInterval = 0
    public private(set) var initialAnimationEndsAt: TimeInterval = 0
    public private(set) var lastObservedContentHeight: Double = 0
    public private(set) var lastAppliedContentHeight: Double = 0
    public private(set) var reapplyCount: Int = 0
    public private(set) var wasCancelledByUser: Bool = false

    public let windowSeconds: TimeInterval
    public let initialAnimationGuardSeconds: TimeInterval
    public let maxReapplyCount: Int

    public init(
        windowSeconds: TimeInterval = Self.defaultWindowSeconds,
        initialAnimationGuardSeconds: TimeInterval = Self.defaultInitialAnimationGuardSeconds,
        maxReapplyCount: Int = 24
    ) {
        self.windowSeconds = max(0.05, windowSeconds)
        self.initialAnimationGuardSeconds = max(0, initialAnimationGuardSeconds)
        self.maxReapplyCount = max(1, maxReapplyCount)
    }

    public mutating func begin(
        now: TimeInterval,
        contentHeight: Double,
        reason: NativeChatBottomSettleReason,
        animateInitialJump: Bool
    ) {
        let safeHeight = contentHeight.isFinite ? max(0, contentHeight) : 0
        self.reason = reason
        self.startedAt = now
        self.deadline = now + windowSeconds
        self.initialAnimationEndsAt = now + (animateInitialJump ? initialAnimationGuardSeconds : 0)
        self.lastObservedContentHeight = safeHeight
        self.lastAppliedContentHeight = safeHeight
        self.reapplyCount = 0
        self.wasCancelledByUser = false
    }

    public mutating func cancel(userInterrupted: Bool) {
        self.reason = nil
        self.deadline = 0
        self.initialAnimationEndsAt = 0
        self.wasCancelledByUser = userInterrupted
    }

    public func isActive(at now: TimeInterval) -> Bool {
        reason != nil && now < deadline
    }

    public mutating func shouldSuppressUnpin(at now: TimeInterval, isUserInteracting: Bool) -> Bool {
        if isUserInteracting {
            if reason != nil {
                cancel(userInterrupted: true)
            }
            return false
        }
        guard reason != nil else { return false }
        if now >= deadline {
            cancel(userInterrupted: false)
            return false
        }
        return true
    }

    public mutating func shouldReapplyOnContentResize(
        now: TimeInterval,
        newContentHeight: Double,
        distanceFromBottom: Double,
        isUserInteracting: Bool
    ) -> Bool {
        if isUserInteracting {
            if reason != nil {
                cancel(userInterrupted: true)
            }
            return false
        }
        guard reason != nil else { return false }
        if now >= deadline {
            cancel(userInterrupted: false)
            return false
        }
        guard newContentHeight.isFinite, distanceFromBottom.isFinite else { return false }
        let safeHeight = max(0, newContentHeight)
        let grew = (safeHeight - lastObservedContentHeight) > Self.contentGrowthEpsilonPoints
            || (safeHeight - lastAppliedContentHeight) > Self.contentGrowthEpsilonPoints
        lastObservedContentHeight = safeHeight
        guard grew, distanceFromBottom > Self.bottomConvergenceTolerancePoints else {
            return false
        }
        guard reapplyCount < maxReapplyCount else {
            cancel(userInterrupted: false)
            return false
        }
        lastAppliedContentHeight = safeHeight
        reapplyCount += 1
        return true
    }

    public mutating func evaluateTimerCheck(
        now: TimeInterval,
        contentHeight: Double,
        distanceFromBottom: Double,
        isUserInteracting: Bool
    ) -> NativeChatBottomSettleTimerDecision {
        if isUserInteracting {
            if reason != nil {
                cancel(userInterrupted: true)
            }
            return .inactive
        }
        guard reason != nil else { return .inactive }
        if now >= deadline {
            cancel(userInterrupted: false)
            return .expired
        }
        let safeHeight = contentHeight.isFinite ? max(0, contentHeight) : lastObservedContentHeight
        let safeDistance = distanceFromBottom.isFinite ? max(0, distanceFromBottom) : 0
        let remaining = max(0.01, deadline - now)
        let nextDelay = min(Self.timerPollIntervalSeconds, remaining)

        if now < initialAnimationEndsAt {
            let grew = (safeHeight - lastAppliedContentHeight) > Self.contentGrowthEpsilonPoints
            lastObservedContentHeight = safeHeight
            if grew && safeDistance > Self.bottomConvergenceTolerancePoints && reapplyCount < maxReapplyCount {
                lastAppliedContentHeight = safeHeight
                reapplyCount += 1
                return .reapply(delaySeconds: nextDelay)
            }
            let waitUntilGuardOrPoll = min(max(0.01, initialAnimationEndsAt - now), nextDelay)
            return .wait(delaySeconds: waitUntilGuardOrPoll)
        }

        lastObservedContentHeight = safeHeight
        if safeDistance > Self.bottomConvergenceTolerancePoints {
            guard reapplyCount < maxReapplyCount else {
                cancel(userInterrupted: false)
                return .expired
            }
            lastAppliedContentHeight = safeHeight
            reapplyCount += 1
            return .reapply(delaySeconds: nextDelay)
        }

        return .wait(delaySeconds: nextDelay)
    }
}

// MARK: - Conversation Markdown Export (Part 4 `/export` & Part 6)

public enum NativeChatTranscriptExporter {
    public static func toMarkdown(
        title: String?,
        timeline: [NativeChatTimelineItem],
        compactionSummaries: [String: NativeChatCompactionDetail] = [:],
        commandOutputIDs: Set<String> = [],
        pageDeltaIDs: Set<String> = []
    ) -> String {
        var sections: [String] = []
        let cleanTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !cleanTitle.isEmpty {
            sections.append("# \(cleanTitle)")
        }

        for item in timeline {
            switch item {
            case .message(_, .user, let text, let attachments, _, _):
                var block = "## User\n\n"
                if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    block += text
                } else if !attachments.isEmpty {
                    block += "_Attachments: \(attachments.joined(separator: ", "))_"
                } else {
                    block += "_Image prompt_"
                }
                if !attachments.isEmpty && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    block += "\n\n_Attachments: \(attachments.joined(separator: ", "))_"
                }
                sections.append(block)

            case .message(_, .assistant, let text, _, _, _):
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    sections.append("## Assistant\n\n\(trimmed)")
                }

            case .message(_, .system, let text, _, _, _):
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    sections.append("> \(trimmed)")
                }

            case .thinking:
                break

            case .toolCall(let tool):
                let statusSuffix = tool.status == .error ? " (failed)" : (tool.status == .denied ? " (denied)" : "")
                sections.append("_Tool: `\(tool.name)` — \(tool.summary)\(statusSuffix)_")

            case .browserHelp(let help):
                sections.append("> Browser help: \(help.reason)")

            case .notice(let id, _, let text):
                if pageDeltaIDs.contains(id) {
                    // Matches `apps/web/src/agent/transcript-export.ts`: omit raw untrusted `page_delta` cards.
                    break
                } else if let compaction = compactionSummaries[id] {
                    var block = "---\n\n_\(compaction.headlineText)_"
                    if !compaction.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        block += "\n\n```\n\(compaction.summary)\n```"
                    }
                    sections.append(block)
                } else if commandOutputIDs.contains(id) {
                    sections.append("```\n\(text)\n```")
                } else if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    sections.append("> \(text)")
                }

            case .turnFooter:
                break
            }
        }

        return sections.joined(separator: "\n\n") + (sections.isEmpty ? "" : "\n")
    }

    public static func suggestedFilename(title: String?, customArg: String? = nil) -> String {
        let rawBase: String
        if let custom = customArg?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
            rawBase = custom
        } else if let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            rawBase = title
        } else {
            rawBase = "conversation"
        }
        let cleaned = rawBase
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: "\\", with: "-")
            .replacingOccurrences(of: ":", with: "-")
            .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
        let stem = cleaned.isEmpty ? "conversation" : String(cleaned.prefix(80))
        return stem.lowercased().hasSuffix(".md") ? stem : "\(stem).md"
    }
}

// MARK: - Composer Up/Down Prompt History Navigator (PA-439)

/// Result of stepping through in-memory prompt history via Up/Down arrow keys.
public struct NativePromptHistoryStepResult: Equatable, Sendable {
    public let consumed: Bool
    public let nextDraft: String?

    public init(consumed: Bool, nextDraft: String?) {
        self.consumed = consumed
        self.nextDraft = nextDraft
    }
}

/// Pure, Foundation-only state machine for Up/Down prompt history navigation.
///
/// Crucially, `handleDraftDidChange(_:history:)` keeps `index` intact when the
/// incoming draft equals `history[index]` so async SwiftUI `.onChange` delivery
/// after programmatic history assignment never breaks multi-step navigation.
public struct NativeChatPromptHistoryNavigator: Equatable, Sendable {
    public private(set) var index: Int?
    public private(set) var savedDraft: String

    public init(index: Int? = nil, savedDraft: String = "") {
        self.index = index
        self.savedDraft = savedDraft
    }

    public mutating func stepPrevious(
        currentDraft: String,
        history: [String]
    ) -> NativePromptHistoryStepResult {
        guard !history.isEmpty else {
            return NativePromptHistoryStepResult(consumed: false, nextDraft: nil)
        }
        if let current = index {
            let next = min(history.count - 1, current + 1)
            guard next != current else {
                return NativePromptHistoryStepResult(consumed: true, nextDraft: nil)
            }
            index = next
            return NativePromptHistoryStepResult(consumed: true, nextDraft: history[next])
        }
        guard currentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return NativePromptHistoryStepResult(consumed: false, nextDraft: nil)
        }
        savedDraft = currentDraft
        index = 0
        return NativePromptHistoryStepResult(consumed: true, nextDraft: history[0])
    }

    public mutating func stepNext(history: [String]) -> NativePromptHistoryStepResult {
        guard let current = index else {
            return NativePromptHistoryStepResult(consumed: false, nextDraft: nil)
        }
        if current > 0 && current - 1 < history.count {
            let prev = current - 1
            index = prev
            return NativePromptHistoryStepResult(consumed: true, nextDraft: history[prev])
        }
        let restore = savedDraft
        index = nil
        savedDraft = ""
        return NativePromptHistoryStepResult(consumed: true, nextDraft: restore)
    }

    /// Call from SwiftUI `.onChange(of: draftText)`: preserves the active history
    /// cursor when `newDraft` matches `history[index]` and resets only when the user
    /// edits away from that entry.
    public mutating func handleDraftDidChange(_ newDraft: String, history: [String]) {
        guard let current = index else { return }
        if current >= 0 && current < history.count && newDraft == history[current] {
            return
        }
        index = nil
        savedDraft = ""
    }

    public mutating func reset() {
        index = nil
        savedDraft = ""
    }
}
