// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "Orbery",
    platforms: [.macOS(.v13)],
    targets: [
        .executableTarget(name: "Orbery", path: "Sources/Orbery")
    ]
)
