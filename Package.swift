// swift-tools-version: 5.9
import PackageDescription

// Capacitor only (Swift Package Manager). Cordova builds use plugin.xml and src/ios.
// Capacitor names the package after the npm name: cordova-plugin-cipiko-push.
let package = Package(
    name: "CordovaPluginCipikoPush",
    platforms: [.iOS(.v15)],
    products: [
        .library(name: "CordovaPluginCipikoPush", targets: ["CipikoPush"])
    ],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", from: "8.0.0")
    ],
    targets: [
        .target(
            name: "CipikoPush",
            dependencies: [.product(name: "Capacitor", package: "capacitor-swift-pm")],
            path: "ios/Sources/CipikoPush")
    ]
)
