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
        .package(path: "../../../packages/swift-brand"),
        .package(path: "../../../packages/swift-ui"),
    ],
    targets: [
        .target(
            name: "MagimailSwift",
            dependencies: [
                .product(name: "SuiteRPC", package: "swift-rpc"),
                .product(name: "SuiteBrand", package: "swift-brand"),
                .product(name: "SuiteUI", package: "swift-ui"),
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
