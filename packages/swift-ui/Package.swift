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
/// consumed by SwiftPM path dependency from apps/*/native/ui/Package.swift.
let package = Package(
    name: "AppUI",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "AppUI", targets: ["AppUI"]),
    ],
    dependencies: [
        .package(path: "../swift-rpc"),
    ],
    targets: [
        .target(
            name: "AppUI",
            dependencies: [.product(name: "AppRPC", package: "swift-rpc")],
            path: "Sources/AppUI"
        ),
        .testTarget(
            name: "AppUITests",
            dependencies: ["AppUI"],
            path: "Tests/AppUITests"
        ),
    ]
)
