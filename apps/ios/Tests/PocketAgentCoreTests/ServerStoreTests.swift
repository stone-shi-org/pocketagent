import XCTest
@testable import PocketAgentCore

@MainActor
final class ServerStoreTests: XCTestCase {
    func testAddSelectAndPersist() throws {
        let persistence = InMemoryServerStorePersistence()
        let store = ServerStore(persistence: persistence)
        XCTAssertTrue(store.profiles.isEmpty)
        XCTAssertNil(store.activeProfile)

        let first = try store.add(name: "Home Hub", urlString: "https://hub.example.com/", kind: .hub, lastVersion: "0.1.0")
        XCTAssertEqual(store.profiles.count, 1)
        XCTAssertEqual(store.activeProfileID, first.id)

        let second = try store.add(name: "LAN Box", urlString: "http://192.168.1.20:8787/", select: false)
        XCTAssertEqual(store.profiles.count, 2)
        XCTAssertEqual(store.activeProfileID, first.id)

        XCTAssertTrue(store.select(id: second.id))
        XCTAssertEqual(store.activeProfile?.id, second.id)
        XCTAssertFalse(store.select(id: UUID()))
        XCTAssertEqual(store.activeProfile?.id, second.id)

        // Reload from shared persistence.
        let reloaded = ServerStore(persistence: persistence)
        XCTAssertEqual(reloaded.profiles.map(\.urlString), ["https://hub.example.com", "http://192.168.1.20:8787"])
        XCTAssertEqual(reloaded.activeProfileID, second.id)
    }

    func testRejectsDuplicateNormalizedURLs() throws {
        let store = ServerStore(persistence: InMemoryServerStorePersistence())
        let first = try store.add(name: "Hub", urlString: "https://hub.example.com:443/")
        XCTAssertThrowsError(try store.add(name: "Dup", urlString: "HTTPS://HUB.EXAMPLE.COM")) { error in
            XCTAssertEqual(error as? ServerStoreError, .duplicateURL("https://hub.example.com"))
        }

        let second = try store.add(name: "Other", urlString: "https://other.example.com")
        XCTAssertThrowsError(try store.update(id: second.id, name: "Clash", urlString: "https://hub.example.com/")) { error in
            XCTAssertEqual(error as? ServerStoreError, .duplicateURL("https://hub.example.com"))
        }

        // Updating a profile with its own normalized URL succeeds.
        let updated = try store.update(id: first.id, name: "Renamed Hub", urlString: "https://hub.example.com")
        XCTAssertEqual(updated.name, "Renamed Hub")
    }

    func testUpdateAndNotFound() throws {
        let store = ServerStore(persistence: InMemoryServerStorePersistence())
        let item = try store.add(name: "Box", urlString: "http://10.0.0.2:8787")

        let updated = try store.update(
            id: item.id,
            name: "Workstation",
            urlString: "http://10.0.0.2:8788/",
            kind: .standalone,
            lastVersion: "0.2.0"
        )
        XCTAssertEqual(updated.name, "Workstation")
        XCTAssertEqual(updated.urlString, "http://10.0.0.2:8788")
        XCTAssertEqual(updated.kind, .standalone)
        XCTAssertEqual(updated.lastVersion, "0.2.0")

        XCTAssertThrowsError(try store.update(id: UUID(), name: "Ghost", urlString: "https://ghost.example.com")) { error in
            XCTAssertEqual(error as? ServerStoreError, .notFound)
        }
    }

    func testReorderMoveSemantics() throws {
        let store = ServerStore(persistence: InMemoryServerStorePersistence())
        let a = try store.add(name: "A", urlString: "https://a.example.com")
        let b = try store.add(name: "B", urlString: "https://b.example.com")
        let c = try store.add(name: "C", urlString: "https://c.example.com")

        // Move first item to end (SwiftUI destination = 3).
        store.move(fromOffsets: IndexSet(integer: 0), toOffset: 3)
        XCTAssertEqual(store.profiles.map(\.id), [b.id, c.id, a.id])

        // Move last item to front.
        store.move(fromOffsets: IndexSet(integer: 2), toOffset: 0)
        XCTAssertEqual(store.profiles.map(\.id), [a.id, b.id, c.id])
    }

    func testDeleteFallbackSelection() throws {
        let store = ServerStore(persistence: InMemoryServerStorePersistence())
        let a = try store.add(name: "A", urlString: "https://a.example.com")
        let b = try store.add(name: "B", urlString: "https://b.example.com")
        let c = try store.add(name: "C", urlString: "https://c.example.com")

        // Active is c; deleting c selects b (last remaining).
        store.delete(id: c.id)
        XCTAssertEqual(store.activeProfileID, b.id)

        // Deleting a (non-active) keeps b active.
        store.delete(id: a.id)
        XCTAssertEqual(store.activeProfileID, b.id)

        // Deleting the last profile clears activeProfileID.
        store.delete(id: b.id)
        XCTAssertTrue(store.profiles.isEmpty)
        XCTAssertNil(store.activeProfileID)
    }

    func testCorruptedPersistenceRecoversCleanly() {
        let persistence = InMemoryServerStorePersistence(initialData: Data("not-json".utf8))
        let store = ServerStore(persistence: persistence)
        XCTAssertTrue(store.profiles.isEmpty)
        XCTAssertNil(store.activeProfileID)
    }
}
