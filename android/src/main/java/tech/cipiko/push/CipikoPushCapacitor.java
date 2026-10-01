package tech.cipiko.push;

import android.app.Activity;
import android.content.pm.PackageInfo;
import android.os.Build;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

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
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Capacitor flavour of the self-hosted CodePush replacement.
 *
 * Capacitor serves the app from https://localhost through its own local server, and
 * reads the folder to serve from the "CapWebViewSettings" preferences right after
 * plugins load. So load() settles the launch bookkeeping and points that preference
 * at the active OTA bundle (or clears it for the APK's bundled build); the origin
 * stays the same, so localStorage and cookies survive updates.
 *
 * ponytail: the state machine, checks and file layout are the same as the Cordova
 * plugin (src/android/CipikoPushPlugin.java); change both together, and extract a
 * shared core if they start to drift.
 */
@CapacitorPlugin(name = "CipikoPush")
public class CipikoPushCapacitor extends Plugin {

    private static final Object LOCK = new Object();

    // Capacitor's own preference for the folder it serves (com.getcapacitor.plugin.WebView).
    private static final String WEBVIEW_PREFS = "CapWebViewSettings";
    private static final String SERVER_PATH = "serverBasePath";

    // Bundle promoted during this launch: CodePush's isFirstRun, which stays true after
    // notifyApplicationReady.
    private static String firstRunHash;

    // Downloads run here, off the bridge thread every plugin call shares.
    private final ExecutorService worker = Executors.newSingleThreadExecutor();

    private File rootDir;
    private File bundlesDir;
    private File stateFile;

    @Override
    public void load() {
        rootDir = new File(getContext().getFilesDir(), "cipikopush");
        bundlesDir = new File(rootDir, "bundles");
        stateFile = new File(rootDir, "state.json");
        //noinspection ResultOfMethodCallIgnored
        bundlesDir.mkdirs();
        // Runs once per bridge, which is once per WebView: a recreated Activity is a new launch.
        synchronized (LOCK) {
            File active = null;
            try {
                JSONObject s = loadState();
                firstRunHash = null;
                if (!binaryId().equals(s.optString("binaryId"))) {
                    // A new binary ships its own web build; bundles built for the old one may not fit it.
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
                active = activeDir(s);
            } catch (Exception e) {
                active = null; // never let bookkeeping brick startup
            }
            serveFrom(active);
        }
    }

    // ---- actions --------------------------------------------------------------

    @PluginMethod
    public void getInfo(PluginCall call) {
        try {
            JSONObject s;
            synchronized (LOCK) { s = loadState(); }
            JSObject state = new JSObject();
            state.put("active", orNull(s.optJSONObject("active")));
            state.put("pending", orNull(s.optJSONObject("pending")));
            state.put("previous", orNull(s.optJSONObject("previous")));
            state.put("readyPending", s.optBoolean("readyPending"));
            state.put("failedHashes", s.getJSONArray("failedHashes"));
            state.put("firstRunHash", firstRunHash == null ? JSONObject.NULL : firstRunHash);
            JSObject info = new JSObject();
            info.put("appVersion", versionName());
            info.put("serverUrl", getConfig().getString("serverUrl", ""));
            info.put("deploymentKey", getConfig().getString("androidDeploymentKey", ""));
            info.put("state", state);
            call.resolve(info);
        } catch (Exception e) {
            call.reject("getInfo: " + e.getMessage());
        }
    }

    @PluginMethod
    public void download(PluginCall call) {
        final JSObject pkg = call.getObject("pkg");
        worker.execute(() -> {
            File tmpZip = null;
            File staging = null;
            try {
                String hash = hashOf(pkg);
                long size = pkg.getLong("packageSize");
                // Check the signature first: a bundle we would refuse is not worth the bandwidth.
                if (!verifySignature(hash, pkg.getString("signature"))) {
                    throw new SecurityException("signature invalid (check the publicKey in capacitor.config.json)");
                }
                File dir = new File(bundlesDir, hash);
                if (!new File(dir, "index.html").isFile()) {
                    File tmpDir = new File(rootDir, "tmp");
                    //noinspection ResultOfMethodCallIgnored
                    tmpDir.mkdirs();
                    tmpZip = new File(tmpDir, hash + ".zip");
                    downloadTo(pkg.getString("downloadUrl"), tmpZip, size);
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
                call.resolve(pkg);
            } catch (Exception e) {
                if (staging != null) deleteRecursive(staging);
                call.reject("download: " + e.getMessage());
            } finally {
                if (tmpZip != null) //noinspection ResultOfMethodCallIgnored
                    tmpZip.delete();
            }
        });
    }

    @PluginMethod
    public void install(PluginCall call) {
        try {
            JSObject pkg = call.getObject("pkg");
            String hash = hashOf(pkg);
            if (!new File(new File(bundlesDir, hash), "index.html").isFile()) throw new IOException("package is not downloaded");
            synchronized (LOCK) {
                JSONObject s = loadState();
                s.put("pending", pkg);
                saveState(s);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("install: " + e.getMessage());
        }
    }

    @PluginMethod
    public void notifyApplicationReady(PluginCall call) {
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
            call.resolve();
        } catch (Exception e) {
            call.reject("notifyApplicationReady: " + e.getMessage());
        }
    }

    @PluginMethod
    public void restartApplication(PluginCall call) {
        try {
            File active;
            boolean promoted = false;
            synchronized (LOCK) {
                JSONObject s = loadState();
                if (s.optJSONObject("pending") != null) {
                    promote(s);
                    saveState(s);
                    promoted = true;
                }
                active = activeDir(s);
                serveFrom(active);
            }
            final File dir = active;
            final boolean swap = promoted;
            getBridge().executeOnMainThread(() -> {
                // Both reload the start page; setServerBasePath first switches the folder served.
                if (swap && dir != null) getBridge().setServerBasePath(dir.getAbsolutePath());
                else getBridge().reload();
            });
            call.resolve();
        } catch (Exception e) {
            call.reject("restartApplication: " + e.getMessage());
        }
    }

    @PluginMethod
    public void takeReports(PluginCall call) {
        try {
            JSONArray reports;
            synchronized (LOCK) {
                JSONObject s = loadState();
                reports = s.getJSONArray("pendingReports");
                s.put("pendingReports", new JSONArray());
                saveState(s);
            }
            JSObject out = new JSObject();
            out.put("reports", reports);
            call.resolve(out);
        } catch (Exception e) {
            call.reject("takeReports: " + e.getMessage());
        }
    }

    // ---- state machine ----------------------------------------------------------

    /** Where Capacitor serves the app from on its next load; null = the APK's bundled build. */
    private void serveFrom(File dir) {
        getContext().getSharedPreferences(WEBVIEW_PREFS, Activity.MODE_PRIVATE).edit()
                .putString(SERVER_PATH, dir == null ? "" : dir.getAbsolutePath())
                .apply();
    }

    private File activeDir(JSONObject s) {
        JSONObject active = s.optJSONObject("active");
        File dir = active == null ? null : new File(bundlesDir, active.optString("packageHash"));
        return dir != null && new File(dir, "index.html").isFile() ? dir : null;
    }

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
                // corrupt state: start over on the bundled build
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
            String pub = getConfig().getString("publicKey", "");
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

    private void downloadTo(String url, File dest, long size) throws IOException {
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
                        JSObject progress = new JSObject();
                        progress.put("receivedBytes", received);
                        progress.put("totalBytes", size);
                        notifyListeners("downloadProgress", progress);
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
        return getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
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
