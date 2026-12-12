// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MagimailSwift",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "MagimailSwift", targets: ["MagimailSwift"]),
    ],
    dependencies: [
        .package(path: "../../../packages/swift-rpc"),
        .package(path: "../../../packages/swift-secret-file"),
        .package(path: "../../../packages/swift-brand"),
        .package(path: "../../../packages/swift-ui"),
    ],
    targets: [
        .target(
            name: "MagimailSwift",
            dependencies: [
                .product(name: "AppRPC", package: "swift-rpc"),
                .product(name: "AppSecretFile", package: "swift-secret-file"),
                .product(name: "AppBrand", package: "swift-brand"),
                .product(name: "AppUI", package: "swift-ui"),
            ],
            path: "Sources/MagimailSwift"
        ),
        .testTarget(
            name: "MagimailSwiftTests",
            dependencies: ["MagimailSwift"],
            path: "Tests/MagimailSwiftTests"
        ),
    ]
)
