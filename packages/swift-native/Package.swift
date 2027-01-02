// swift-tools-version: 5.9
import PackageDescription

/// Shared in-process AppKit & macOS native foundation for Magimail and Magical.
///
/// Holds native plumbing that must run inside Electron's main process (AppKit
/// NSToolbar lifecycle, item validation, account segmented controls, and WidgetCenter
/// timeline reloads).
///
/// Not a node package, so it carries no package.json and pnpm ignores it. It is
/// consumed by SwiftPM path dependency from apps/*/native/addon/Package.swift.
let package = Package(
    name: "AppNative",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "AppNative", targets: ["AppNative"]),
    ],
    dependencies: [
        .package(path: "../swift-rpc"),
    ],
    targets: [
        .target(
            name: "AppNative",
            dependencies: [.product(name: "AppRPC", package: "swift-rpc")],
            path: "Sources/AppNative"
        ),
        .testTarget(
            name: "AppNativeTests",
            dependencies: ["AppNative"],
            path: "Tests/AppNativeTests"
        ),
    ]
)
