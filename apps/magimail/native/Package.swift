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
                .product(name: "MagimailHelperLib", package: "swift"),
                .product(name: "SuiteNative", package: "swift-native"),
                .product(name: "HelperRPC", package: "swift-rpc"),
            ],
            path: "Sources"
        ),
    ]
)
