package tech.cipiko.push;

import android.content.pm.PackageInfo;
import android.os.Build;
import android.util.Base64;
import android.webkit.WebResourceResponse;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.ConfigXmlParser;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.CordovaPluginPathHandler;
import org.apache.cordova.CordovaWebView;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Self-hosted CodePush replacement.
 *
 * cordova-android 11+ serves the app from https://localhost through WebViewAssetLoader
 * and asks plugin path handlers first, so the active OTA bundle is served from the
 * files dir under the same origin: localStorage and cookies survive updates.
 *
 * State lives in files/cipikopush/state.json:
 *   active / pending / previous  package objects (bundle dir = bundles/<packageHash>)
 *   readyPending                 active was promoted and has not confirmed it booted
 *   failedHashes                 bundles that were rolled back
 *   pendingReports               [{deploymentKey, label, status}] for JS to post
 *   binaryId                     identifies the installed binary; a change wipes everything
 */
public class CipikoPushPlugin extends CordovaPlugin {

    private static final Object LOCK = new Object();

    // Launch bookkeeping runs once per WebView. Cordova re-creates plugins inside the same
    // WebView when a page loads with recreatePlugins=true, and running it again then would
    // roll back the bundle that was just promoted. A new Activity (exitApp, Back on older
    // Android, then relaunch in the same process) brings a new WebView and runs it again.
    private static WeakReference<CordovaWebView> launchedFor;

    // Bundle promoted during this launch: CodePush's isFirstRun, which stays true after
    // notifyApplicationReady.
    private static String firstRunHash;

    private File rootDir;
    private File bundlesDir;
    private File stateFile;
    private volatile File activeDir; // null = serve the APK's bundled www

    @Override
    protected void pluginInitialize() {
        rootDir = new File(cordova.getContext().getFilesDir(), "cipikopush");
        bundlesDir = new File(rootDir, "bundles");
        stateFile = new File(rootDir, "state.json");
        //noinspection ResultOfMethodCallIgnored
        bundlesDir.mkdirs();
        synchronized (LOCK) {
            try {
                JSONObject s = loadState();
                if (launchedFor == null || launchedFor.get() != webView) {
                    launchedFor = new WeakReference<>(webView);
                    firstRunHash = null;
                    if (!binaryId().equals(s.optString("binaryId"))) {
                        // A new binary ships its own www; bundles built for the old one may not fit it.
                        deleteRecursive(bundlesDir);
                        //noinspection ResultOfMethodCallIgnored
                        bundlesDir.mkdirs();
                        s = emptyState();
                    } else if (s.optBoolean("readyPending")) {
                        rollback(s);
                    } else if (s.optJSONObject("pending") != null) {
                        promote(s);
                    }
                    saveState(s);
                    prune(s);
                }
                applyActive(s);
            } catch (Exception e) {
                activeDir = null; // never let bookkeeping brick startup
            }
        }
    }

    @Override
    public CordovaPluginPathHandler getPathHandler() {
        return new CordovaPluginPathHandler(path -> {
            File dir = activeDir;
            if (dir == null) return null; // fall through to the APK's www
            try {
                String p = path == null ? "" : path;
                if (p.startsWith("/")) p = p.substring(1);
                if (p.isEmpty()) p = "index.html";
                File base = dir.getCanonicalFile();
                File file = new File(base, p).getCanonicalFile();
                // Never serve outside the bundle dir.
                if (!file.getPath().startsWith(base.getPath() + File.separator) || !file.isFile()) return null;
                return new WebResourceResponse(mimeOf(file.getName()), null, new FileInputStream(file));
            } catch (IOException e) {
                return null;
            }
        });
    }

    @Override
    public boolean execute(String action, JSONArray args, CallbackContext cb) {
        final JSONObject pkg = args.optJSONObject(0);
        switch (action) {
            case "getInfo": cordova.getThreadPool().execute(() -> getInfo(cb)); return true;
            case "download": cordova.getThreadPool().execute(() -> download(pkg, cb)); return true;
            case "install": cordova.getThreadPool().execute(() -> install(pkg, cb)); return true;
            case "notifyApplicationReady": cordova.getThreadPool().execute(() -> notifyApplicationReady(cb)); return true;
            case "restartApplication": cordova.getThreadPool().execute(() -> restartApplication(cb)); return true;
            case "takeReports": cordova.getThreadPool().execute(() -> takeReports(cb)); return true;
            default: return false;
        }
    }

    // ---- actions --------------------------------------------------------------

    private void getInfo(CallbackContext cb) {
        try {
            JSONObject s;
            synchronized (LOCK) { s = loadState(); }
            JSONObject state = new JSONObject()
                    .put("active", orNull(s.optJSONObject("active")))
                    .put("pending", orNull(s.optJSONObject("pending")))
                    .put("previous", orNull(s.optJSONObject("previous")))
                    .put("readyPending", s.optBoolean("readyPending"))
                    .put("failedHashes", s.getJSONArray("failedHashes"))
                    .put("firstRunHash", firstRunHash == null ? JSONObject.NULL : firstRunHash);
            cb.success(new JSONObject()
                    .put("appVersion", versionName())
                    .put("serverUrl", preferences.getString("CipikoPushServerUrl", ""))
                    .put("deploymentKey", preferences.getString("CipikoPushDeploymentKey", ""))
                    .put("state", state));
        } catch (Exception e) {
            cb.error("getInfo: " + e.getMessage());
        }
    }

    private void download(JSONObject pkg, CallbackContext cb) {
        File tmpZip = null;
        File staging = null;
        try {
            String hash = hashOf(pkg);
            long size = pkg.getLong("packageSize");
            // Check the signature first: a bundle we would refuse is not worth the bandwidth.
            if (!verifySignature(hash, pkg.getString("signature"))) {
                throw new SecurityException("signature invalid (check CipikoPushPublicKey)");
            }
            File dir = new File(bundlesDir, hash);
            if (!new File(dir, "index.html").isFile()) {
                File tmpDir = new File(rootDir, "tmp");
                //noinspection ResultOfMethodCallIgnored
                tmpDir.mkdirs();
                tmpZip = new File(tmpDir, hash + ".zip");
                downloadTo(pkg.getString("downloadUrl"), tmpZip, size, cb);
                if (tmpZip.length() != size) throw new SecurityException("size mismatch");
                if (!sha256Hex(tmpZip).equals(hash)) throw new SecurityException("sha256 mismatch");
                staging = new File(bundlesDir, ".tmp-" + hash);
                deleteRecursive(staging);
                //noinspection ResultOfMethodCallIgnored
                staging.mkdirs();
                unzip(tmpZip, staging);
                if (!new File(staging, "index.html").isFile()) throw new IOException("bundle has no index.html at its root");
                synchronized (LOCK) {
                    deleteRecursive(dir);
                    if (!staging.renameTo(dir)) throw new IOException("could not move the bundle into place");
                }
                staging = null;
            }
            cb.success(pkg);
        } catch (Exception e) {
            if (staging != null) deleteRecursive(staging);
            cb.error("download: " + e.getMessage());
        } finally {
            if (tmpZip != null) //noinspection ResultOfMethodCallIgnored
                tmpZip.delete();
        }
    }

    private void install(JSONObject pkg, CallbackContext cb) {
        try {
            String hash = hashOf(pkg);
            if (!new File(new File(bundlesDir, hash), "index.html").isFile()) throw new IOException("package is not downloaded");
            synchronized (LOCK) {
                JSONObject s = loadState();
                s.put("pending", pkg);
                saveState(s);
            }
            cb.success();
        } catch (Exception e) {
            cb.error("install: " + e.getMessage());
        }
    }

    private void notifyApplicationReady(CallbackContext cb) {
        try {
            synchronized (LOCK) {
                JSONObject s = loadState();
                if (s.optBoolean("readyPending")) {
                    s.put("readyPending", false);
                    JSONObject active = s.optJSONObject("active");
                    if (active != null) s.getJSONArray("pendingReports").put(report(active, "installed"));
                    saveState(s);
                }
            }
            cb.success();
        } catch (Exception e) {
            cb.error("notifyApplicationReady: " + e.getMessage());
        }
    }

    private void restartApplication(CallbackContext cb) {
        try {
            synchronized (LOCK) {
                JSONObject s = loadState();
                if (s.optJSONObject("pending") != null) {
                    promote(s);
                    saveState(s);
                    applyActive(s);
                }
            }
            ConfigXmlParser parser = new ConfigXmlParser();
            parser.parse(cordova.getContext());
            String url = parser.getLaunchUrl();
            // recreatePlugins=false keeps this plugin and its promoted state alive across the reload.
            cordova.getActivity().runOnUiThread(() -> webView.loadUrlIntoView(url, false));
            cb.success();
        } catch (Exception e) {
            cb.error("restartApplication: " + e.getMessage());
        }
    }

    private void takeReports(CallbackContext cb) {
        try {
            JSONArray reports;
            synchronized (LOCK) {
                JSONObject s = loadState();
                reports = s.getJSONArray("pendingReports");
                s.put("pendingReports", new JSONArray());
                saveState(s);
            }
            cb.success(reports);
        } catch (Exception e) {
            cb.error("takeReports: " + e.getMessage());
        }
    }

    // ---- state machine ----------------------------------------------------------

    private JSONObject emptyState() throws JSONException {
        return new JSONObject()
                .put("binaryId", binaryId())
                .put("active", JSONObject.NULL)
                .put("pending", JSONObject.NULL)
                .put("previous", JSONObject.NULL)
                .put("readyPending", false)
                .put("failedHashes", new JSONArray())
                .put("pendingReports", new JSONArray());
    }

    private JSONObject loadState() throws JSONException {
        if (stateFile.isFile()) {
            try {
                return new JSONObject(readFile(stateFile));
            } catch (Exception ignored) {
                // corrupt state: start over on the bundled www
            }
        }
        return emptyState();
    }

    private void saveState(JSONObject s) throws IOException {
        File tmp = new File(rootDir, "state.json.tmp");
        writeFile(tmp, s.toString());
        if (!tmp.renameTo(stateFile)) throw new IOException("could not save state");
    }

    private static void promote(JSONObject s) throws JSONException {
        JSONObject pending = s.optJSONObject("pending");
        s.put("previous", orNull(s.optJSONObject("active")));
        s.put("active", orNull(pending));
        s.put("pending", JSONObject.NULL);
        s.put("readyPending", true);
        firstRunHash = pending == null ? null : pending.optString("packageHash");
    }

    private static void rollback(JSONObject s) throws JSONException {
        JSONObject bad = s.optJSONObject("active");
        if (bad != null) {
            s.getJSONArray("failedHashes").put(bad.optString("packageHash"));
            s.getJSONArray("pendingReports").put(report(bad, "failed"));
        }
        s.put("active", orNull(s.optJSONObject("previous")));
        s.put("previous", JSONObject.NULL);
        s.put("pending", JSONObject.NULL);
        s.put("readyPending", false);
    }

    private void applyActive(JSONObject s) {
        JSONObject active = s.optJSONObject("active");
        File dir = active == null ? null : new File(bundlesDir, active.optString("packageHash"));
        activeDir = dir != null && new File(dir, "index.html").isFile() ? dir : null;
    }

    /** Launch-time only: at runtime a download may be mid-flight in bundles/. */
    private void prune(JSONObject s) {
        File[] dirs = bundlesDir.listFiles();
        if (dirs == null) return;
        Set<String> keep = new HashSet<>();
        for (String k : new String[]{"active", "pending", "previous"}) {
            JSONObject p = s.optJSONObject(k);
            if (p != null) keep.add(p.optString("packageHash"));
        }
        for (File d : dirs) if (!keep.contains(d.getName())) deleteRecursive(d);
    }

    private static JSONObject report(JSONObject pkg, String status) throws JSONException {
        return new JSONObject()
                .put("deploymentKey", pkg.optString("deploymentKey"))
                .put("label", pkg.optString("label"))
                .put("status", status);
    }

    private static Object orNull(JSONObject o) {
        return o == null ? JSONObject.NULL : o;
    }

    /** The hash names a directory, so it must be exactly 64 hex chars. */
    private static String hashOf(JSONObject pkg) throws JSONException {
        if (pkg == null) throw new IllegalArgumentException("package required");
        String hash = pkg.getString("packageHash").toLowerCase(Locale.ROOT);
        if (!hash.matches("[a-f0-9]{64}")) throw new SecurityException("bad package hash");
        return hash;
    }

    // ---- crypto / io --------------------------------------------------------------

    private boolean verifySignature(String message, String signatureB64) {
        try {
            String pub = preferences.getString("CipikoPushPublicKey", "");
            if (pub == null || pub.isEmpty()) return false;
            PublicKey key = KeyFactory.getInstance("EC")
                    .generatePublic(new X509EncodedKeySpec(Base64.decode(pub, Base64.DEFAULT)));
            Signature sig = Signature.getInstance("SHA256withECDSA");
            sig.initVerify(key);
            sig.update(message.getBytes(StandardCharsets.UTF_8));
            return sig.verify(Base64.decode(signatureB64, Base64.DEFAULT));
        } catch (Exception e) {
            return false;
        }
    }

    private void downloadTo(String url, File dest, long size, CallbackContext cb) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setConnectTimeout(20000);
        conn.setReadTimeout(60000);
        try {
            int code = conn.getResponseCode();
            if (code != 200) throw new IOException("bundle HTTP " + code);
            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 OutputStream out = new FileOutputStream(dest)) {
                byte[] buf = new byte[16384];
                long received = 0;
                int n;
                int lastPct = -1;
                while ((n = in.read(buf)) != -1) {
                    received += n;
                    if (received > size) throw new SecurityException("bundle is larger than announced");
                    out.write(buf, 0, n);
                    int pct = (int) (received * 100 / Math.max(size, 1));
                    if (pct != lastPct) {
                        lastPct = pct;
                        sendProgress(cb, received, size);
                    }
                }
            }
        } finally {
            conn.disconnect();
        }
    }

    private static void unzip(File zip, File targetDir) throws IOException {
        String basePath = targetDir.getCanonicalPath();
        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zip)))) {
            ZipEntry entry;
            byte[] buf = new byte[16384];
            while ((entry = zis.getNextEntry()) != null) {
                File out = new File(targetDir, entry.getName());
                String outPath = out.getCanonicalPath();
                if (!outPath.startsWith(basePath + File.separator)) {
                    throw new SecurityException("zip entry escapes the bundle: " + entry.getName());
                }
                if (entry.isDirectory()) {
                    //noinspection ResultOfMethodCallIgnored
                    out.mkdirs();
                } else {
                    File parent = out.getParentFile();
                    if (parent != null) //noinspection ResultOfMethodCallIgnored
                        parent.mkdirs();
                    try (OutputStream os = new FileOutputStream(out)) {
                        int n;
                        while ((n = zis.read(buf)) != -1) os.write(buf, 0, n);
                    }
                }
                zis.closeEntry();
            }
        }
    }

    private static String sha256Hex(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new BufferedInputStream(new FileInputStream(f))) {
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) != -1) md.update(buf, 0, n);
        }
        StringBuilder sb = new StringBuilder();
        for (byte b : md.digest()) sb.append(String.format("%02x", b & 0xff));
        return sb.toString();
    }

    private void sendProgress(CallbackContext cb, long received, long total) {
        try {
            PluginResult r = new PluginResult(PluginResult.Status.OK, new JSONObject()
                    .put("progress", true).put("receivedBytes", received).put("totalBytes", total));
            r.setKeepCallback(true);
            cb.sendPluginResult(r);
        } catch (JSONException ignored) {
        }
    }

    private String binaryId() {
        try {
            PackageInfo pi = packageInfo();
            long code = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
            return code + ":" + pi.lastUpdateTime;
        } catch (Exception e) {
            return "unknown";
        }
    }

    private String versionName() {
        try {
            return packageInfo().versionName;
        } catch (Exception e) {
            return "0.0.0";
        }
    }

    private PackageInfo packageInfo() throws Exception {
        return cordova.getContext().getPackageManager().getPackageInfo(cordova.getContext().getPackageName(), 0);
    }

    private static final Map<String, String> MIME = new HashMap<>();
    static {
        MIME.put("html", "text/html"); MIME.put("htm", "text/html");
        MIME.put("js", "application/javascript"); MIME.put("mjs", "application/javascript");
        MIME.put("css", "text/css"); MIME.put("json", "application/json"); MIME.put("map", "application/json");
        MIME.put("png", "image/png"); MIME.put("jpg", "image/jpeg"); MIME.put("jpeg", "image/jpeg");
        MIME.put("gif", "image/gif"); MIME.put("svg", "image/svg+xml"); MIME.put("webp", "image/webp");
        MIME.put("ico", "image/x-icon"); MIME.put("woff", "font/woff"); MIME.put("woff2", "font/woff2");
        MIME.put("ttf", "font/ttf"); MIME.put("wasm", "application/wasm");
        MIME.put("txt", "text/plain"); MIME.put("xml", "text/xml");
        MIME.put("mp3", "audio/mpeg"); MIME.put("mp4", "video/mp4");
    }

    private static String mimeOf(String name) {
        int dot = name.lastIndexOf('.');
        String type = dot >= 0 ? MIME.get(name.substring(dot + 1).toLowerCase(Locale.ROOT)) : null;
        return type != null ? type : "application/octet-stream";
    }

    private static String readFile(File f) throws IOException {
        try (InputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) bos.write(buf, 0, n);
            return bos.toString("UTF-8");
        }
    }

    private static void writeFile(File f, String content) throws IOException {
        try (OutputStream out = new FileOutputStream(f)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] kids = f.isDirectory() ? f.listFiles() : null;
        if (kids != null) for (File k : kids) deleteRecursive(k);
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
