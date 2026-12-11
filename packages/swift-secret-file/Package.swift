// swift-tools-version: 5.9
import PackageDescription

/// Sealed local cache files, for both apps' native and Swift surfaces.
///
/// The format is pinned and `packages/core/src/secret-file.ts` writes the same
/// bytes, so a drift here is a widget that stops rendering. Each app carried its
/// own copy of this, 263 lines each and identical apart from the keychain service
/// names; the names stay in the app, which is the only part that differs.
///
/// Not a node package, so it carries no package.json and pnpm ignores it. It is
/// consumed by SwiftPM path dependency from apps/*/native/Package.swift and
/// apps/*/swift/Package.swift, and by each widget extension's Xcode target, which
/// links it as a local package rather than compiling the file by reference.
let package = Package(
    name: "AppSecretFile",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "AppSecretFile", targets: ["AppSecretFile"]),
    ],
    targets: [
        .target(
            name: "AppSecretFile",
            path: "Sources/AppSecretFile"
        ),
        .testTarget(
            name: "AppSecretFileTests",
            dependencies: ["AppSecretFile"],
            path: "Tests/AppSecretFileTests"
        ),
    ]
)
