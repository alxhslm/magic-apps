// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MagicalNative",
    platforms: [.macOS(.v14)],
    products: [
        .library(
            name: "MagicalNative",
            type: .dynamic,
            targets: ["MagicalNative"]
        ),
    ],
    dependencies: [
        .package(path: "../swift"),
        .package(path: "../../../packages/swift-native"),
        .package(path: "../../../packages/swift-rpc"),
        .package(path: "../../../packages/swift-secret-file"),
    ],
    targets: [
        .target(
            name: "MagicalNative",
            dependencies: [
                .product(name: "MagicalSwift", package: "swift"),
                .product(name: "AppNative", package: "swift-native"),
                .product(name: "AppRPC", package: "swift-rpc"),
                .product(name: "AppSecretFile", package: "swift-secret-file"),
            ],
            path: "Sources"
        ),
        .testTarget(
            name: "MagicalNativeTests",
            dependencies: ["MagicalNative"],
            path: "Tests"
        ),
    ]
)
