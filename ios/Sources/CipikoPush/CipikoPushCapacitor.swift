import Foundation
import Capacitor
import CryptoKit
import Compression

/**
 * Capacitor flavour of the self-hosted CodePush replacement for iOS.
 *
 * Capacitor serves the app from capacitor://localhost out of a folder it calls the
 * server base path. Plugins load while the bridge is built, before the first page
 * request, so load() settles the launch bookkeeping and points that path at the
 * active OTA bundle; the origin stays the same, so localStorage survives updates.
 *
 * ponytail: the state machine, checks and file layout are the same as the Cordova
 * plugin (src/ios/CipikoPushPlugin.swift); change both together, and extract a
 * shared core if they start to drift.
 */
@objc(CipikoPushCapacitor)
public class CipikoPushCapacitor: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CipikoPushCapacitor"
    public let jsName = "CipikoPush"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "download", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "install", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "notifyApplicationReady", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restartApplication", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "takeReports", returnType: CAPPluginReturnPromise),
    ]

    private let lock = NSLock()
    private var rootDir: URL!
    private var bundlesDir: URL!
    private var stateFile: URL!
    // Bundle promoted during this launch: CodePush's isFirstRun, which stays true after
    // notifyApplicationReady.
    private var firstRunHash: String?

    private func setting(_ key: String) -> String {
        getConfig().getString(key) ?? ""
    }

    override public func load() {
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
            // A new binary ships its own web build; bundles built for the old one may not fit it.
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
        let active = activeDir(s)
        lock.unlock()

        // Before the first page load, so the bundled build never flashes up first.
        if let active = active { bridge?.setServerBasePath(active.path) }
    }

    // ---- actions -------------------------------------------------------------------

    @objc func getInfo(_ call: CAPPluginCall) {
        lock.lock()
        let s = loadState()
        lock.unlock()
        call.resolve([
            "appVersion": appVersion(),
            "serverUrl": setting("serverUrl"),
            "deploymentKey": setting("iosDeploymentKey"),
            "state": [
                "active": s["active"] ?? NSNull(),
                "pending": s["pending"] ?? NSNull(),
                "previous": s["previous"] ?? NSNull(),
                "readyPending": s["readyPending"] ?? false,
                "failedHashes": s["failedHashes"] ?? [String](),
                "firstRunHash": firstRunHash ?? NSNull(),
            ],
        ])
    }

    @objc func download(_ call: CAPPluginCall) {
        // Off the bridge queue every plugin call shares.
        DispatchQueue.global(qos: .utility).async {
            let fm = FileManager.default
            var staging: URL?
            var tmpZip: URL?
            do {
                guard let pkg = call.getObject("pkg"),
                      let hash = Self.hash(pkg),
                      let signature = pkg["signature"] as? String,
                      let urlString = pkg["downloadUrl"] as? String,
                      let url = URL(string: urlString) else { throw PushError.msg("malformed package") }
                let size = (pkg["packageSize"] as? NSNumber)?.int64Value ?? -1
                // Check the signature first: a bundle we would refuse is not worth the bandwidth.
                guard self.verifySignature(hash, signature) else {
                    throw PushError.msg("signature invalid (check the publicKey in capacitor.config.json)")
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
                            self.notifyListeners("downloadProgress", data: ["receivedBytes": received, "totalBytes": size])
                        }
                    }
                    let actualSize = ((try fm.attributesOfItem(atPath: zip.path))[.size] as? NSNumber)?.int64Value
                    guard actualSize == size else { throw PushError.msg("size mismatch") }
                    guard try Self.sha256Hex(zip) == hash else { throw PushError.msg("sha256 mismatch") }

                    let stage = self.bundlesDir.appendingPathComponent(".tmp-\(hash)", isDirectory: true)
                    staging = stage
                    try? fm.removeItem(at: stage)
                    try fm.createDirectory(at: stage, withIntermediateDirectories: true)
                    try Self.unzip(zip, to: stage)
                    guard fm.fileExists(atPath: stage.appendingPathComponent("index.html").path) else {
                        throw PushError.msg("bundle has no index.html at its root")
                    }
                    self.lock.lock()
                    defer { self.lock.unlock() }
                    try? fm.removeItem(at: dir)
                    try fm.moveItem(at: stage, to: dir)
                    staging = nil
                }
                call.resolve(pkg)
            } catch {
                if let staging = staging { try? fm.removeItem(at: staging) }
                call.reject("download: \(error)")
            }
            if let tmpZip = tmpZip { try? fm.removeItem(at: tmpZip) }
        }
    }

    @objc func install(_ call: CAPPluginCall) {
        guard let pkg = call.getObject("pkg"), let hash = Self.hash(pkg),
              FileManager.default.fileExists(atPath: bundlesDir.appendingPathComponent("\(hash)/index.html").path) else {
            call.reject("install: package is not downloaded")
            return
        }
        lock.lock()
        var s = loadState()
        s["pending"] = pkg
        saveState(s)
        lock.unlock()
        call.resolve()
    }

    @objc func notifyApplicationReady(_ call: CAPPluginCall) {
        lock.lock()
        var s = loadState()
        if (s["readyPending"] as? Bool) == true {
            s["readyPending"] = false
            if let active = s["active"] as? [String: Any] { Self.queue(&s, active, "installed") }
            saveState(s)
        }
        lock.unlock()
        call.resolve()
    }

    @objc func restartApplication(_ call: CAPPluginCall) {
        lock.lock()
        var s = loadState()
        if s["pending"] is [String: Any] {
            promote(&s)
            saveState(s)
        }
        let active = activeDir(s)
        lock.unlock()
        DispatchQueue.main.async {
            guard let bridge = self.bridge else { return call.reject("restartApplication: no bridge") }
            if let active = active { bridge.setServerBasePath(active.path) }
            _ = bridge.webView?.load(URLRequest(url: bridge.config.serverURL))
            call.resolve()
        }
    }

    @objc func takeReports(_ call: CAPPluginCall) {
        lock.lock()
        var s = loadState()
        let reports = s["pendingReports"] as? [[String: Any]] ?? []
        s["pendingReports"] = [[String: Any]]()
        saveState(s)
        lock.unlock()
        call.resolve(["reports": reports])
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

    private func activeDir(_ s: [String: Any]) -> URL? {
        guard let active = s["active"] as? [String: Any], let hash = Self.hash(active) else { return nil }
        let dir = bundlesDir.appendingPathComponent(hash, isDirectory: true)
        return FileManager.default.fileExists(atPath: dir.appendingPathComponent("index.html").path) ? dir : nil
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

    // ---- crypto / net / zip -----------------------------------------------------------

    private func verifySignature(_ message: String, _ signatureB64: String) -> Bool {
        guard let keyData = Data(base64Encoded: setting("publicKey")),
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

    /**
     * Extracts a zip as `cipiko-push release` writes it (stored or deflated entries,
     * no zip64). It only ever runs on a bundle whose size, sha256 and signature
     * already checked out, so a malformed archive here is not a threat model.
     * ponytail: no SSZipArchive, whose Swift package needs iOS 15.5 while Capacitor
     * apps declare 15.0.
     */
    static func unzip(_ zip: URL, to dest: URL) throws {
        let data = try Data(contentsOf: zip, options: .mappedIfSafe)
        func u16(_ o: Int) throws -> Int {
            guard o >= 0, o + 2 <= data.count else { throw PushError.msg("truncated zip") }
            return Int(data[o]) | Int(data[o + 1]) << 8
        }
        func u32(_ o: Int) throws -> Int {
            let low = try u16(o), high = try u16(o + 2)
            return low | high << 16
        }

        var end = data.count - 22 // end-of-central-directory record, after any comment
        while end >= 0, try u32(end) != 0x0605_4b50 { end -= 1 }
        guard end >= 0 else { throw PushError.msg("not a zip") }
        let base = dest.standardizedFileURL.path
        var p = try u32(end + 16)
        let count = try u16(end + 10)
        for _ in 0..<count {
            guard try u32(p) == 0x0201_4b50 else { throw PushError.msg("bad zip directory") }
            let method = try u16(p + 10), packed = try u32(p + 20), size = try u32(p + 24)
            let nameLength = try u16(p + 28), extraLength = try u16(p + 30), commentLength = try u16(p + 32)
            let local = try u32(p + 42)
            guard p + 46 + nameLength <= data.count else { throw PushError.msg("truncated zip") }
            let name = String(decoding: data[(p + 46)..<(p + 46 + nameLength)], as: UTF8.self)
            p += 46 + nameLength + extraLength + commentLength

            let out = dest.appendingPathComponent(name).standardizedFileURL
            guard out.path.hasPrefix(base + "/") else { throw PushError.msg("zip entry escapes the bundle: \(name)") }
            if name.hasSuffix("/") {
                try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
                continue
            }
            guard try u32(local) == 0x0403_4b50 else { throw PushError.msg("bad zip entry: \(name)") }
            let localName = try u16(local + 26), localExtra = try u16(local + 28)
            let start = local + 30 + localName + localExtra
            guard start + packed <= data.count else { throw PushError.msg("truncated zip") }
            let raw = data.subdata(in: start..<(start + packed))
            let bytes: Data
            switch method {
            case 0: bytes = raw
            case 8: bytes = try inflate(raw, size: size)
            default: throw PushError.msg("unsupported zip method \(method) for \(name)")
            }
            try FileManager.default.createDirectory(at: out.deletingLastPathComponent(), withIntermediateDirectories: true)
            try bytes.write(to: out)
        }
    }

    /** Raw deflate, which is what Compression calls ZLIB. */
    private static func inflate(_ src: Data, size: Int) throws -> Data {
        guard size > 0 else { return Data() }
        var out = Data(count: size)
        let written = out.withUnsafeMutableBytes { dst in
            src.withUnsafeBytes { s in
                compression_decode_buffer(dst.bindMemory(to: UInt8.self).baseAddress!, size,
                                          s.bindMemory(to: UInt8.self).baseAddress!, src.count, nil, COMPRESSION_ZLIB)
            }
        }
        guard written == size else { throw PushError.msg("inflate failed") }
        return out
    }

    // ---- helpers ---------------------------------------------------------------------

    private func appVersion() -> String {
        (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "0.0.0"
    }

    private func binaryId() -> String {
        appVersion() + ":" + ((Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "0")
    }

    private func excludeFromBackup(_ url: URL) {
        var u = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? u.setResourceValues(values)
    }
}

enum PushError: Error, CustomStringConvertible {
    case msg(String)
    var description: String { if case .msg(let m) = self { return m } else { return "" } }
}
