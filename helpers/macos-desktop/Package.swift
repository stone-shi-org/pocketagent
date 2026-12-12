// swift-tools-version: 5.9
// PA-279: macOS desktop control helper for PocketAgent.
// Runs in the logged-in Aqua GUI session under the per-user LaunchAgent
// (`scripts/macos/pocketagent-launchagent.sh`), speaking the shared NDJSON
// MCP JSON-RPC 2.0 stdio contract (`docs/desktop-helper-contract.md`).

import PackageDescription

let package = Package(
    name: "PocketAgentDesktopHelper",
    platforms: [
        .macOS(.v13),
    ],
    products: [
        .library(
            name: "DesktopHelperCore",
            targets: ["DesktopHelperCore"]
        ),
        .executable(
            name: "pocketagent-desktop-helper",
            targets: ["pocketagent-desktop-helper"]
        ),
    ],
    targets: [
        .target(
            name: "DesktopHelperCore",
            path: "Sources/DesktopHelperCore",
            linkerSettings: [
                .linkedFramework("AppKit", .when(platforms: [.macOS])),
                .linkedFramework("ApplicationServices", .when(platforms: [.macOS])),
                .linkedFramework("Carbon", .when(platforms: [.macOS])),
                .linkedFramework("CoreGraphics", .when(platforms: [.macOS])),
                .linkedFramework("CoreImage", .when(platforms: [.macOS])),
                .linkedFramework("CoreMedia", .when(platforms: [.macOS])),
                .linkedFramework("CoreVideo", .when(platforms: [.macOS])),
                .linkedFramework("ImageIO", .when(platforms: [.macOS])),
                .linkedFramework("ScreenCaptureKit", .when(platforms: [.macOS])),
                .linkedFramework("UniformTypeIdentifiers", .when(platforms: [.macOS])),
            ]
        ),
        .executableTarget(
            name: "pocketagent-desktop-helper",
            dependencies: ["DesktopHelperCore"],
            path: "Sources/DesktopHelperCLI"
        ),
        .testTarget(
            name: "DesktopHelperCoreTests",
            dependencies: ["DesktopHelperCore"],
            path: "Tests/DesktopHelperCoreTests"
        ),
    ]
)
