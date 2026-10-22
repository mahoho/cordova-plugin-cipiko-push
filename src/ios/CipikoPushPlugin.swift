import Foundation
import WebKit
import CryptoKit
import SSZipArchive

/**
 * Self-hosted CodePush replacement for iOS. Both serving modes keep the origin
 * stable, so localStorage survives updates:
 *  - file:// (cordova-ios default): point WKWebView at the active bundle with
 *    loadFileURL:allowingReadAccessToURL:.
 *  - custom scheme (<preference name="scheme" value="app" />): cordova-ios asks
 *    plugins first through overrideSchemeTask:, so serve from the active bundle.
 * Same state machine and checks as Android (see CipikoPushPlugin.java).
 */
@available(iOS 13.0, *)
@objc(CipikoPushPlugin)
class CipikoPushPlugin: CDVPlugin {

    private let lock = NSLock()
    private var rootDir: URL!
    private var bundlesDir: URL!
    private var stateFile: URL!
    private var activeDir: URL? // nil = serve the app bundle's www
    // Bundle promoted during this launch: CodePush's isFirstRun, which stays true after
    // notifyApplicationReady.
    private var firstRunHash: String?

    private func setting(_ key: String) -> String {
        (commandDelegate.settings[key.lowercased()] as? String) ?? ""
    }

    /** The custom scheme cordova-ios serves from, or nil in file:// mode. */
    private var scheme: String? {
        let s = setting("scheme")
        return s.isEmpty || WKWebView.handlesURLScheme(s) ? nil : s
    }

    private var startPage: String {
        (viewController as? CDVViewController)?.startPage ?? "index.html"
    }

    override func pluginInitialize() {
        let fm = FileManager.default
        let library = try! fm.url(for: .libraryDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        rootDir = library.appendingPathComponent("NoCloud/cipikopush", isDirectory: true)
        bundlesDir = rootDir.appendingPathComponent("bundles", isDirectory: true)
        stateFile = rootDir.appendingPathComponent("state.json")
        try? fm.createDirectory(at: bundlesDir, withIntermediateDirectories: true)
        excludeFromBackup(rootDir)

        lock.lock()
        var s = loadState()
        if (s["binaryId"] as? String) != binaryId() {
            // A new binary ships its own www; bundles built for the old one may not fit it.
            try? fm.removeItem(at: bundlesDir)
            try? fm.createDirectory(at: bundlesDir, withIntermediateDirectories: true)
            s = emptyState()
        } else if (s["readyPending"] as? Bool) == true {
            rollback(&s)
        } else if s["pending"] is [String: Any] {
            promote(&s)
        }
        saveState(s)
        prune(s)
        applyActive(s)
        lock.unlock()

        // file:// mode swaps the WebView over once cordova has started its own load.
        // Scheme mode needs nothing here: overrideSchemeTask serves the active bundle.
        if scheme == nil && activeDir != nil {
            DispatchQueue.main.async { self.loadStart() }
        }
    }

    // ---- custom scheme serving ---------------------------------------------------

    @objc(overrideSchemeTask:)
    func overrideSchemeTask(_ task: WKURLSchemeTask) -> Bool {
        guard let dir = activeDir, let url = task.request.url else { return false }
        var path = url.path
        if path.hasPrefix("/_app_file_") { return false } // cordova's own file proxy
        if path.isEmpty || path == "/" || url.pathExtension.isEmpty { path = "/" + startPage }
        let base = dir.standardizedFileURL.path
        let file = dir.appendingPathComponent(path).standardizedFileURL
        guard file.path.hasPrefix(base + "/"), let data = try? Data(contentsOf: file) else { return false }
        let headers = ["Content-Type": Self.mimeType(file.pathExtension), "Cache-Control": "no-cache"]
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: headers)!)
        task.didReceive(data)
        task.didFinish()
        return true
    }

    // ---- actions -------------------------------------------------------------------

    @objc(getInfo:)
    func getInfo(_ command: CDVInvokedUrlCommand) {
        commandDelegate.run(inBackground: {
            self.lock.lock()
            let s = self.loadState()
            self.lock.unlock()
            self.ok(command, [
                "appVersion": self.appVersion(),
                "serverUrl": self.setting("CipikoPushServerUrl"),
                "deploymentKey": self.setting("CipikoPushDeploymentKey"),
                "state": [
                    "active": s["active"] ?? NSNull(),
                    "pending": s["pending"] ?? NSNull(),
                    "previous": s["previous"] ?? NSNull(),
                    "readyPending": s["readyPending"] ?? false,
                    "failedHashes": s["failedHashes"] ?? [String](),
                    "firstRunHash": self.firstRunHash ?? NSNull(),
                ],
            ])
        })
    }

    @objc(download:)
    func download(_ command: CDVInvokedUrlCommand) {
        commandDelegate.run(inBackground: {
            let fm = FileManager.default
            var staging: URL?
            var tmpZip: URL?
            do {
                guard let pkg = command.argument(at: 0) as? [String: Any],
                      let hash = Self.hash(pkg),
                      let signature = pkg["signature"] as? String,
                      let urlString = pkg["downloadUrl"] as? String,
                      let url = URL(string: urlString) else { throw PushError.msg("malformed package") }
                let size = (pkg["packageSize"] as? NSNumber)?.int64Value ?? -1
                // Check the signature first: a bundle we would refuse is not worth the bandwidth.
                guard self.verifySignature(hash, signature) else {
                    throw PushError.msg("signature invalid (check CipikoPushPublicKey)")
                }

                let dir = self.bundlesDir.appendingPathComponent(hash, isDirectory: true)
                if !fm.fileExists(atPath: dir.appendingPathComponent("index.html").path) {
                    let zip = self.rootDir.appendingPathComponent("\(hash).zip")
                    tmpZip = zip
                    var lastPct = -1
                    try self.fetch(url, to: zip) { received, total in
                        let pct = total > 0 ? Int(received * 100 / total) : 0
                        if pct != lastPct {
                            lastPct = pct
                            self.progress(command, received, size)
                        }
                    }
                    let actualSize = ((try fm.attributesOfItem(atPath: zip.path))[.size] as? NSNumber)?.int64Value
                    guard actualSize == size else { throw PushError.msg("size mismatch") }
                    guard try Self.sha256Hex(zip) == hash else { throw PushError.msg("sha256 mismatch") }

                    let stage = self.bundlesDir.appendingPathComponent(".tmp-\(hash)", isDirectory: true)
                    staging = stage
                    try? fm.removeItem(at: stage)
                    try fm.createDirectory(at: stage, withIntermediateDirectories: true)
                    // SSZipArchive drops entries that would escape the destination (zip-slip).
                    guard SSZipArchive.unzipFile(atPath: zip.path, toDestination: stage.path) else {
                        throw PushError.msg("unzip failed")
                    }
                    guard fm.fileExists(atPath: stage.appendingPathComponent("index.html").path) else {
                        throw PushError.msg("bundle has no index.html at its root")
                    }
                    self.lock.lock()
                    defer { self.lock.unlock() }
                    try? fm.removeItem(at: dir)
                    try fm.moveItem(at: stage, to: dir)
                    staging = nil
                }
                self.ok(command, pkg)
            } catch {
                if let staging = staging { try? fm.removeItem(at: staging) }
                self.fail(command, "download: \(error)")
            }
            if let tmpZip = tmpZip { try? fm.removeItem(at: tmpZip) }
        })
    }

    @objc(install:)
    func install(_ command: CDVInvokedUrlCommand) {
        commandDelegate.run(inBackground: {
            guard let pkg = command.argument(at: 0) as? [String: Any], let hash = Self.hash(pkg),
                  FileManager.default.fileExists(atPath: self.bundlesDir.appendingPathComponent("\(hash)/index.html").path) else {
                self.fail(command, "install: package is not downloaded")
                return
            }
            self.lock.lock()
            var s = self.loadState()
            s["pending"] = pkg
            self.saveState(s)
            self.lock.unlock()
            self.ok(command, nil)
        })
    }

    @objc(notifyApplicationReady:)
    func notifyApplicationReady(_ command: CDVInvokedUrlCommand) {
        commandDelegate.run(inBackground: {
            self.lock.lock()
            var s = self.loadState()
            if (s["readyPending"] as? Bool) == true {
                s["readyPending"] = false
                if let active = s["active"] as? [String: Any] { Self.queue(&s, active, "installed") }
                self.saveState(s)
            }
            self.lock.unlock()
            self.ok(command, nil)
        })
    }

    @objc(restartApplication:)
    func restartApplication(_ command: CDVInvokedUrlCommand) {
        lock.lock()
        var s = loadState()
        if s["pending"] is [String: Any] {
            promote(&s)
            saveState(s)
            applyActive(s)
        }
        lock.unlock()
        DispatchQueue.main.async {
            self.loadStart()
            self.ok(command, nil)
        }
    }

    @objc(takeReports:)
    func takeReports(_ command: CDVInvokedUrlCommand) {
        commandDelegate.run(inBackground: {
            self.lock.lock()
            var s = self.loadState()
            let reports = s["pendingReports"] as? [[String: Any]] ?? []
            s["pendingReports"] = [[String: Any]]()
            self.saveState(s)
            self.lock.unlock()
            self.commandDelegate.send(CDVPluginResult(status: CDVCommandStatus_OK, messageAs: reports), callbackId: command.callbackId)
        })
    }

    // ---- state machine -------------------------------------------------------------

    private func emptyState() -> [String: Any] {
        ["binaryId": binaryId(), "active": NSNull(), "pending": NSNull(), "previous": NSNull(),
         "readyPending": false, "failedHashes": [String](), "pendingReports": [[String: Any]]()]
    }

    private func loadState() -> [String: Any] {
        guard let data = try? Data(contentsOf: stateFile),
              let s = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return emptyState() }
        return s
    }

    private func saveState(_ s: [String: Any]) {
        if let data = try? JSONSerialization.data(withJSONObject: s) {
            try? data.write(to: stateFile, options: .atomic)
        }
    }

    private func promote(_ s: inout [String: Any]) {
        firstRunHash = (s["pending"] as? [String: Any]).flatMap(Self.hash)
        s["previous"] = s["active"] ?? NSNull()
        s["active"] = s["pending"] ?? NSNull()
        s["pending"] = NSNull()
        s["readyPending"] = true
    }

    private func rollback(_ s: inout [String: Any]) {
        if let bad = s["active"] as? [String: Any] {
            var failed = s["failedHashes"] as? [String] ?? []
            if let hash = bad["packageHash"] as? String { failed.append(hash) }
            s["failedHashes"] = failed
            Self.queue(&s, bad, "failed")
        }
        s["active"] = s["previous"] ?? NSNull()
        s["previous"] = NSNull()
        s["pending"] = NSNull()
        s["readyPending"] = false
    }

    private static func queue(_ s: inout [String: Any], _ pkg: [String: Any], _ status: String) {
        var reports = s["pendingReports"] as? [[String: Any]] ?? []
        reports.append(["deploymentKey": pkg["deploymentKey"] ?? "", "label": pkg["label"] ?? "", "status": status])
        s["pendingReports"] = reports
    }

    private func applyActive(_ s: [String: Any]) {
        guard let active = s["active"] as? [String: Any], let hash = Self.hash(active) else {
            activeDir = nil
            return
        }
        let dir = bundlesDir.appendingPathComponent(hash, isDirectory: true)
        activeDir = FileManager.default.fileExists(atPath: dir.appendingPathComponent("index.html").path) ? dir : nil
    }

    /** Launch-time only: at runtime a download may be mid-flight in bundles/. */
    private func prune(_ s: [String: Any]) {
        let keep = ["active", "pending", "previous"].compactMap { (s[$0] as? [String: Any]).flatMap(Self.hash) }
        let names = (try? FileManager.default.contentsOfDirectory(atPath: bundlesDir.path)) ?? []
        for name in names where !keep.contains(name) {
            try? FileManager.default.removeItem(at: bundlesDir.appendingPathComponent(name))
        }
    }

    /** The hash names a directory, so it must be exactly 64 hex chars. */
    private static func hash(_ pkg: [String: Any]) -> String? {
        guard let h = (pkg["packageHash"] as? String)?.lowercased(),
              h.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil else { return nil }
        return h
    }

    private func loadStart() {
        guard let webView = webView as? WKWebView else { return }
        if let scheme = scheme {
            let host = setting("hostname").isEmpty ? "localhost" : setting("hostname")
            if let url = URL(string: "\(scheme)://\(host)/\(startPage)") { webView.load(URLRequest(url: url)) }
        } else {
            let dir = activeDir ?? Bundle.main.bundleURL.appendingPathComponent("www", isDirectory: true)
            webView.loadFileURL(dir.appendingPathComponent(startPage), allowingReadAccessTo: dir)
        }
    }

    // ---- crypto / net ----------------------------------------------------------------

    private func verifySignature(_ message: String, _ signatureB64: String) -> Bool {
        // CryptoKit's DER initializers need iOS 14; older iOS stays on the bundled build.
        guard #available(iOS 14.0, *) else { return false }
        guard let keyData = Data(base64Encoded: setting("CipikoPushPublicKey")),
              let sigData = Data(base64Encoded: signatureB64) else { return false }
        do {
            let key = try P256.Signing.PublicKey(derRepresentation: keyData)
            let signature = try P256.Signing.ECDSASignature(derRepresentation: sigData)
            return key.isValidSignature(signature, for: Data(message.utf8)) // hashes with SHA-256
        } catch {
            return false
        }
    }

    private func fetch(_ url: URL, to dest: URL, onProgress: @escaping (Int64, Int64) -> Void) throws {
        let done = DispatchSemaphore(value: 0)
        var failure: Error?
        let task = URLSession.shared.downloadTask(with: url) { tmp, response, error in
            defer { done.signal() }
            if let error = error { failure = error; return }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200, let tmp = tmp else { failure = PushError.msg("bundle HTTP \(status)"); return }
            do {
                try? FileManager.default.removeItem(at: dest)
                try FileManager.default.moveItem(at: tmp, to: dest) // tmp is deleted when this block returns
            } catch {
                failure = error
            }
        }
        let observation = task.progress.observe(\.completedUnitCount) { p, _ in
            onProgress(p.completedUnitCount, p.totalUnitCount)
        }
        task.resume()
        done.wait()
        observation.invalidate()
        if let failure = failure { throw failure }
    }

    private static func sha256Hex(_ url: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = handle.readData(ofLength: 1 << 16)
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    // ---- helpers ---------------------------------------------------------------------

    private func appVersion() -> String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0.0"
    }

    private func binaryId() -> String {
        appVersion() + ":" + ((Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "0")
    }

    private static let mimeTypes: [String: String] = [
        "html": "text/html", "htm": "text/html", "js": "application/javascript", "mjs": "application/javascript",
        "css": "text/css", "json": "application/json", "map": "application/json", "png": "image/png",
        "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif", "svg": "image/svg+xml",
        "webp": "image/webp", "ico": "image/x-icon", "woff": "font/woff", "woff2": "font/woff2",
        "ttf": "font/ttf", "wasm": "application/wasm", "txt": "text/plain", "xml": "text/xml",
        "mp3": "audio/mpeg", "mp4": "video/mp4",
    ]

    private static func mimeType(_ ext: String) -> String {
        mimeTypes[ext.lowercased()] ?? "application/octet-stream"
    }

    private func excludeFromBackup(_ url: URL) {
        var u = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? u.setResourceValues(values)
    }

    private func ok(_ command: CDVInvokedUrlCommand, _ payload: [String: Any]?) {
        let result = payload != nil
            ? CDVPluginResult(status: CDVCommandStatus_OK, messageAs: payload!)
            : CDVPluginResult(status: CDVCommandStatus_OK)
        commandDelegate.send(result, callbackId: command.callbackId)
    }

    private func fail(_ command: CDVInvokedUrlCommand, _ message: String) {
        commandDelegate.send(CDVPluginResult(status: CDVCommandStatus_ERROR, messageAs: message), callbackId: command.callbackId)
    }

    private func progress(_ command: CDVInvokedUrlCommand, _ received: Int64, _ total: Int64) {
        let result: CDVPluginResult = CDVPluginResult(status: CDVCommandStatus_OK,
                                     messageAs: ["progress": true, "receivedBytes": received, "totalBytes": total])
        result.keepCallback = true
        commandDelegate.send(result, callbackId: command.callbackId)
    }
}

enum PushError: Error, CustomStringConvertible {
    case msg(String)
    var description: String { if case .msg(let m) = self { return m } else { return "" } }
}
