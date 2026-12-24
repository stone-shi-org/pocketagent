#if canImport(UIKit)
import PocketAgentUI
import SwiftUI

/// Kept intentionally minimal so unit tests link against `PocketAgentCore`
/// without colliding on `@main`.
@main
struct PocketAgentApp: App {
    var body: some Scene {
        WindowGroup {
            RootShellView()
        }
    }
}
#endif
