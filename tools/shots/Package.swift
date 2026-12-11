// swift-tools-version: 5.9
import PackageDescription

/// Renders the website's native screenshots from the real views, so a shot can
/// never show a layout the app no longer draws.
let package = Package(
    name: "shots",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(path: "magical-swift"),
        .package(path: "magimail-swift"),
    ],
    targets: [
        .executableTarget(
            name: "shots",
            dependencies: [
                .product(name: "MagicalSwift", package: "magical-swift"),
                .product(name: "MagimailSwift", package: "magimail-swift"),
            ],
            path: "Sources/shots"
        ),
        // The SF Symbols the help pages name, rendered as alpha masks for the
        // stylesheet to tint. Depends on nothing, so it builds on its own.
        .executableTarget(
            name: "symbols",
            path: "Sources/symbols"
        ),
    ]
)
