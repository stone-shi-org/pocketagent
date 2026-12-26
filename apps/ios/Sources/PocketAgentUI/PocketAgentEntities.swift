#if canImport(UIKit) && canImport(AppIntents)
import AppIntents
import Foundation
import PocketAgentCore

// MARK: - Dynamic AppEntity Pickers for Apple Shortcuts & Siri (PA-363)

/// Shared factory creating the `PocketAgentEntityQueryEngine` backed by the active
/// server's cached non-sensitive entity metadata and live App Lock state.
enum PocketAgentEntityQueryRuntime {
    static func makeEngine() -> PocketAgentEntityQueryEngine {
        let container = AppGroupContainerResolver.resolve()
        let store = PocketAgentEntityCacheStore(paths: container.paths)
        return PocketAgentEntityQueryEngine(
            store: store,
            lockChecker: RuntimeHeadlessAppLockChecker(),
            activeProfileIDProvider: {
                HeadlessIntentRuntime.resolveActiveProfile().profile?.id
            }
        )
    }
}

// MARK: - 1. Hub Host Entity (`PocketAgentHostEntity`)

/// Native `AppEntity` exposing configured PocketAgent Hub hosts (e.g. `homesrv`, `mbp`)
/// as a live picker in Apple Shortcuts and Siri.
///
/// Backed strictly by cached non-sensitive metadata (`id`, `displayName`, `kind`),
/// refreshed on foreground, cleared on logout/server switch, and refused while App Lock is active.
public struct PocketAgentHostEntity: AppEntity, Equatable, Hashable, Sendable {
    public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Host")
    public static let defaultQuery = PocketAgentHostEntityQuery()

    public let id: String
    public let displayName: String
    public let kind: String
    public let isDefault: Bool

    public init(
        id: String,
        displayName: String,
        kind: String = PocketAgentEntityKind.host.rawValue,
        isDefault: Bool = false
    ) {
        self.id = id
        self.displayName = displayName
        self.kind = kind
        self.isDefault = isDefault
    }

    public init(record: CachedHostEntityRecord) {
        self.id = record.id
        self.displayName = record.displayName
        self.kind = record.kind.rawValue
        self.isDefault = record.isDefault
    }

    public var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(
            title: "\(displayName)",
            subtitle: isDefault ? "Default Host" : "Hub Host",
            image: .init(systemName: "server.rack")
        )
    }
}

public struct PocketAgentHostEntityQuery: EntityStringQuery, Sendable {
    private let engineProvider: @Sendable () -> PocketAgentEntityQueryEngine

    public init() {
        self.engineProvider = { PocketAgentEntityQueryRuntime.makeEngine() }
    }

    public init(engine: PocketAgentEntityQueryEngine) {
        self.engineProvider = { engine }
    }

    public func entities(for identifiers: [String]) async throws -> [PocketAgentHostEntity] {
        try engineProvider().hosts(forIdentifiers: identifiers).map(PocketAgentHostEntity.init(record:))
    }

    public func entities(matching string: String) async throws -> [PocketAgentHostEntity] {
        try engineProvider().matchingHosts(string).map(PocketAgentHostEntity.init(record:))
    }

    public func suggestedEntities() async throws -> [PocketAgentHostEntity] {
        try engineProvider().suggestedHosts().map(PocketAgentHostEntity.init(record:))
    }
}

// MARK: - 2. Pocket Agent Entity (`PocketAgentBotEntity`)

/// Native `AppEntity` exposing configured Pocket Agents (e.g. `Knowledge Mentor`,
/// `Security Reviewer`) as a live picker in Apple Shortcuts and Siri.
public struct PocketAgentBotEntity: AppEntity, Equatable, Hashable, Sendable {
    public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Pocket Agent")
    public static let defaultQuery = PocketAgentBotEntityQuery()

    /// Globally unique ID (`hostID::workspaceID` on Hub, `workspaceID` standalone).
    public let id: String
    public let workspaceID: String
    public let displayName: String
    public let kind: String
    public let hostID: String?
    public let hostLabel: String?
    public let isDefault: Bool

    public init(
        id: String,
        workspaceID: String,
        displayName: String,
        kind: String = PocketAgentEntityKind.pocketAgent.rawValue,
        hostID: String? = nil,
        hostLabel: String? = nil,
        isDefault: Bool = false
    ) {
        self.id = id
        self.workspaceID = workspaceID
        self.displayName = displayName
        self.kind = kind
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.isDefault = isDefault
    }

    public init(record: CachedBotEntityRecord) {
        self.id = record.id
        self.workspaceID = record.workspaceID
        self.displayName = record.displayName
        self.kind = record.kind.rawValue
        self.hostID = record.hostID
        self.hostLabel = record.hostLabel
        self.isDefault = record.isDefault
    }

    public var displayRepresentation: DisplayRepresentation {
        let subtitle: LocalizedStringResource?
        if let hostLabel, !hostLabel.isEmpty {
            subtitle = "\(hostLabel)"
        } else if isDefault {
            subtitle = "Default Pocket Agent"
        } else {
            subtitle = nil
        }
        return DisplayRepresentation(
            title: "\(displayName)",
            subtitle: subtitle,
            image: .init(systemName: "sparkles")
        )
    }
}

public struct PocketAgentBotEntityQuery: EntityStringQuery, Sendable {
    private let engineProvider: @Sendable () -> PocketAgentEntityQueryEngine

    public init() {
        self.engineProvider = { PocketAgentEntityQueryRuntime.makeEngine() }
    }

    public init(engine: PocketAgentEntityQueryEngine) {
        self.engineProvider = { engine }
    }

    public func entities(for identifiers: [String]) async throws -> [PocketAgentBotEntity] {
        try engineProvider().bots(forIdentifiers: identifiers).map(PocketAgentBotEntity.init(record:))
    }

    public func entities(matching string: String) async throws -> [PocketAgentBotEntity] {
        try engineProvider().matchingBots(string).map(PocketAgentBotEntity.init(record:))
    }

    public func suggestedEntities() async throws -> [PocketAgentBotEntity] {
        try engineProvider().suggestedBots().map(PocketAgentBotEntity.init(record:))
    }
}

// MARK: - 3. Notes Vault Entity (`PocketAgentVaultEntity`)

/// Native `AppEntity` exposing configured Notes vaults (e.g. `Personal`, `Engineering`)
/// as a live picker in Apple Shortcuts and Siri.
public struct PocketAgentVaultEntity: AppEntity, Equatable, Hashable, Sendable {
    public static let typeDisplayRepresentation = TypeDisplayRepresentation(name: "Notes Vault")
    public static let defaultQuery = PocketAgentVaultEntityQuery()

    /// Globally unique ID (`hostID::vaultID` on Hub, `vaultID` standalone).
    public let id: String
    public let vaultID: String
    public let displayName: String
    public let kind: String
    public let hostID: String?
    public let hostLabel: String?

    public init(
        id: String,
        vaultID: String,
        displayName: String,
        kind: String = PocketAgentEntityKind.notesVault.rawValue,
        hostID: String? = nil,
        hostLabel: String? = nil
    ) {
        self.id = id
        self.vaultID = vaultID
        self.displayName = displayName
        self.kind = kind
        self.hostID = hostID
        self.hostLabel = hostLabel
    }

    public init(record: CachedVaultEntityRecord) {
        self.id = record.id
        self.vaultID = record.vaultID
        self.displayName = record.displayName
        self.kind = record.kind.rawValue
        self.hostID = record.hostID
        self.hostLabel = record.hostLabel
    }

    public var displayRepresentation: DisplayRepresentation {
        let subtitle: LocalizedStringResource? = hostLabel.flatMap { $0.isEmpty ? nil : "\($0)" }
        return DisplayRepresentation(
            title: "\(displayName)",
            subtitle: subtitle,
            image: .init(systemName: "book.closed")
        )
    }
}

public struct PocketAgentVaultEntityQuery: EntityStringQuery, Sendable {
    private let engineProvider: @Sendable () -> PocketAgentEntityQueryEngine

    public init() {
        self.engineProvider = { PocketAgentEntityQueryRuntime.makeEngine() }
    }

    public init(engine: PocketAgentEntityQueryEngine) {
        self.engineProvider = { engine }
    }

    public func entities(for identifiers: [String]) async throws -> [PocketAgentVaultEntity] {
        try engineProvider().vaults(forIdentifiers: identifiers).map(PocketAgentVaultEntity.init(record:))
    }

    public func entities(matching string: String) async throws -> [PocketAgentVaultEntity] {
        try engineProvider().matchingVaults(string).map(PocketAgentVaultEntity.init(record:))
    }

    public func suggestedEntities() async throws -> [PocketAgentVaultEntity] {
        try engineProvider().suggestedVaults().map(PocketAgentVaultEntity.init(record:))
    }
}
#endif
