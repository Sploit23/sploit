// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "Farol",
    platforms: [.iOS(.v17)],
    products: [
        .executable(name: "Farol", targets: ["Farol"])
    ],
    targets: [
        .executableTarget(name: "Farol", path: "Sources/Farol")
    ]
)
