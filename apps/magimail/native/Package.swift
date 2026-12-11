// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MagimailNative",
    platforms: [.macOS(.v14)],
    products: [
        .library(
            name: "MagimailNative",
            type: .dynamic,
            targets: ["MagimailNative"]
        ),
    ],
    dependencies: [
        .package(path: "../swift"),
        .package(path: "../../../packages/swift-native"),
        .package(path: "../../../packages/swift-rpc"),
    ],
    targets: [
        .target(
            name: "MagimailNative",
            dependencies: [
                .product(name: "MagimailSwift", package: "swift"),
                .product(name: "AppNative", package: "swift-native"),
                .product(name: "AppRPC", package: "swift-rpc"),
            ],
            path: "Sources"
        ),
    ]
)
