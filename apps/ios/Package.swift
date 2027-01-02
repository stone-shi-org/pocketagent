// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "PocketAgent",
    platforms: [
        .iOS(.v17),
        // Included so `swift test` can run `PocketAgentCoreTests` directly on macOS
        // without requiring a simulator boot. UI targets are guarded with `#if canImport(UIKit)`.
        .macOS(.v14),
    ],
    products: [
        // xtool expects exactly one library product representing the main app.
        // Keep the `@main` target nearly empty; tests link against `PocketAgentCore`
        // directly to avoid `duplicate symbol: main`.
        .library(
            name: "PocketAgent",
            targets: ["PocketAgent"]
        ),
    ],
    targets: [
        .target(
            name: "PocketAgentCore",
            resources: [
                .copy("Resources/english-words.txt"),
            ]
        ),
        .target(
            name: "PocketAgentUI",
            dependencies: ["PocketAgentCore"],
            resources: [
                .copy("Resources/BridgeScript.js"),
                .copy("Resources/RichRenderers"),
                .copy("Resources/TerminalFonts"),
            ]
        ),
        .target(
            name: "PocketAgent",
            dependencies: ["PocketAgentUI"]
        ),
        .testTarget(
            name: "PocketAgentCoreTests",
            dependencies: ["PocketAgentCore", "PocketAgentUI"]
        ),
    ]
)
