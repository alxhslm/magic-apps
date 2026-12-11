// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MagicalSwift",
    platforms: [.macOS(.v14)],
    products: [
        // Exposed so `tools/shots` can render the popover for the website.
        .library(name: "MagicalSwift", targets: ["MagicalSwift"]),
    ],
    dependencies: [
        .package(path: "../../../packages/swift-rpc"),
        .package(path: "../../../packages/swift-brand"),
        .package(path: "../../../packages/swift-ui"),
    ],
    targets: [
        .target(
            name: "MagicalSwift",
            dependencies: [
                .product(name: "SuiteRPC", package: "swift-rpc"),
                .product(name: "SuiteBrand", package: "swift-brand"),
                .product(name: "SuiteUI", package: "swift-ui"),
            ],
            path: "Sources/MagicalSwift"
        ),
        .testTarget(
            name: "MagicalSwiftTests",
            dependencies: ["MagicalSwift"],
            path: "Tests/MagicalSwiftTests"
        ),
    ]
)
