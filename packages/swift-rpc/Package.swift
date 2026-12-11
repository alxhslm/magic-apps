// swift-tools-version: 5.9
import PackageDescription

/// The event format the in-process Swift surfaces raise their actions with.
///
/// Not a node package, so it carries no package.json and pnpm ignores it. It is
/// consumed by SwiftPM path dependency from apps/*/swift/Package.swift.
let package = Package(
    name: "SuiteRPC",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "SuiteRPC", targets: ["SuiteRPC"]),
    ],
    targets: [
        .target(name: "SuiteRPC", path: "Sources/SuiteRPC"),
        .testTarget(
            name: "SuiteRPCTests",
            dependencies: ["SuiteRPC"],
            path: "Tests/SuiteRPCTests"
        ),
    ]
)
