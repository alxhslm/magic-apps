// swift-tools-version: 5.9
import PackageDescription

/// Shared SwiftUI chrome for the two apps' settings windows.
///
/// Holds the window and tab host, the account list editor and its row, the
/// default-handler row, and the hex colour helpers. The tabs themselves — what
/// each app's General, Appearance, Notifications and Advanced panes contain —
/// stay in the app, because they read the app's own settings model.
///
/// Not a node package, so it carries no package.json and pnpm ignores it. It is
/// consumed by SwiftPM path dependency from apps/*/swift/Package.swift.
let package = Package(
    name: "SuiteUI",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "SuiteUI", targets: ["SuiteUI"]),
    ],
    dependencies: [
        .package(path: "../swift-rpc"),
    ],
    targets: [
        .target(
            name: "SuiteUI",
            dependencies: [.product(name: "SuiteRPC", package: "swift-rpc")],
            path: "Sources/SuiteUI"
        ),
        .testTarget(
            name: "SuiteUITests",
            dependencies: ["SuiteUI"],
            path: "Tests/SuiteUITests"
        ),
    ]
)
