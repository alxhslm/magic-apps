// swift-tools-version: 5.9
import PackageDescription

/// The event format the in-process Swift surfaces raise their actions with.
///
/// Not a node package, so it carries no package.json and pnpm ignores it. It is
/// consumed by SwiftPM path dependency from apps/*/native/ui/Package.swift.
let package = Package(
    name: "AppRPC",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "AppRPC", targets: ["AppRPC"]),
    ],
    targets: [
        .target(name: "AppRPC", path: "Sources/AppRPC"),
        .testTarget(
            name: "AppRPCTests",
            dependencies: ["AppRPC"],
            path: "Tests/AppRPCTests"
        ),
    ]
)
