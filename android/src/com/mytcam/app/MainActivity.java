package com.mytcam.app;

import android.app.Activity;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.os.Bundle;
import android.util.Log;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

// Runs the myTcam bridge (same Node.js code as the webOS service) with a bundled static
// Node binary, and shows the myTcam UI from it in a full-screen WebView.
public class MainActivity extends Activity {
    static final String TAG = "myTcam";
    static final String VERSION = "1.5.2";
    static final int PORT = 8723;

    WebView web;
    Process node;
    final StringBuilder log = new StringBuilder();

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        web.setWebViewClient(new WebViewClient());
        web.setWebChromeClient(new WebChromeClient());
        setContentView(web);
        page("Starting myTcam " + VERSION + "…", "");
        new Thread(new Runnable() { public void run() { boot(); } }).start();
    }

    void page(String title, String body) {
        final String html = "<html><body style='background:#0b0f14;color:#e6edf3;font-family:sans-serif;padding:24px'>"
            + "<h2>" + esc(title) + "</h2><pre style='white-space:pre-wrap;font-size:12px;color:#9fb0c0'>" + esc(body) + "</pre></body></html>";
        runOnUiThread(new Runnable() { public void run() { web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null); } });
    }

    static String esc(String s) { return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"); }

    void addLog(String line) {
        Log.i(TAG, line);
        synchronized (log) {
            log.append(line).append('\n');
            if (log.length() > 20000) log.delete(0, log.length() - 15000);
        }
    }

    String logText() { synchronized (log) { return log.toString(); } }

    void boot() {
        try {
            File app = new File(getFilesDir(), "app");
            File stamp = new File(app, ".installed");
            if (!stamp.exists() || !VERSION.equals(read(stamp))) {
                addLog("Unpacking app files…");
                deleteTree(app);
                unzip(getAssets().open("app.zip"), getFilesDir());
                write(stamp, VERSION);
            }
            if (!portOpen()) {
                String exe = getApplicationInfo().nativeLibraryDir + "/libnode.so";
                ProcessBuilder pb = new ProcessBuilder(exe, new File(app, "android/start.js").getAbsolutePath());
                pb.directory(app);
                pb.redirectErrorStream(true);
                Map<String, String> env = pb.environment();
                env.put("HOME", getFilesDir().getAbsolutePath());
                env.put("TMPDIR", getCacheDir().getAbsolutePath());
                env.put("MYTCAM_PORT", String.valueOf(PORT));
                env.put("MYTCAM_DNS", dnsServers());
                addLog("Starting " + exe);
                node = pb.start();
                final InputStream out = node.getInputStream();
                new Thread(new Runnable() { public void run() { pump(out); } }).start();
            }
            for (int i = 0; i < 100 && !portOpen(); i++) {
                if (node != null && !alive(node)) break;
                Thread.sleep(200);
            }
            if (portOpen()) {
                runOnUiThread(new Runnable() { public void run() { web.loadUrl("http://127.0.0.1:" + PORT + "/"); } });
            } else {
                page("myTcam could not start", logText());
            }
        } catch (Throwable t) {
            addLog("boot error: " + t);
            page("myTcam could not start", logText());
        }
    }

    static boolean alive(Process p) {
        try { p.exitValue(); return false; } catch (IllegalThreadStateException e) { return true; }
    }

    void pump(InputStream in) {
        try {
            BufferedReader r = new BufferedReader(new InputStreamReader(in, "UTF-8"));
            String line;
            while ((line = r.readLine()) != null) addLog(line);
        } catch (Exception e) { /* process ended */ }
        addLog("bridge process exited");
    }

    boolean portOpen() {
        Socket s = new Socket();
        try { s.connect(new InetSocketAddress("127.0.0.1", PORT), 300); return true; }
        catch (Exception e) { return false; }
        finally { try { s.close(); } catch (Exception e) { /* ignore */ } }
    }

    String dnsServers() {
        StringBuilder sb = new StringBuilder();
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            Network n = cm.getActiveNetwork();
            LinkProperties lp = n == null ? null : cm.getLinkProperties(n);
            if (lp != null) {
                List<InetAddress> list = lp.getDnsServers();
                for (int i = 0; i < list.size(); i++) {
                    if (sb.length() > 0) sb.append(',');
                    sb.append(list.get(i).getHostAddress());
                }
            }
        } catch (Throwable t) { addLog("dns lookup: " + t); }
        return sb.toString();
    }

    static void unzip(InputStream in, File dest) throws Exception {
        ZipInputStream z = new ZipInputStream(in);
        byte[] buf = new byte[65536];
        String root = dest.getCanonicalPath() + File.separator;
        ZipEntry e;
        while ((e = z.getNextEntry()) != null) {
            File f = new File(dest, e.getName());
            if (!f.getCanonicalPath().startsWith(root)) continue; // no path traversal
            if (e.isDirectory()) { f.mkdirs(); continue; }
            f.getParentFile().mkdirs();
            OutputStream o = new FileOutputStream(f);
            int n;
            while ((n = z.read(buf)) > 0) o.write(buf, 0, n);
            o.close();
        }
        z.close();
    }

    static void deleteTree(File f) {
        File[] kids = f.listFiles();
        if (kids != null) for (File k : kids) deleteTree(k);
        f.delete();
    }

    static String read(File f) throws Exception {
        InputStream in = new java.io.FileInputStream(f);
        byte[] b = new byte[64];
        int n = in.read(b);
        in.close();
        return n > 0 ? new String(b, 0, n, "UTF-8").trim() : "";
    }

    static void write(File f, String s) throws Exception {
        OutputStream o = new FileOutputStream(f);
        o.write(s.getBytes("UTF-8"));
        o.close();
    }

    @Override
    public void onBackPressed() {
        // The UI handles the remote's Back key (461) itself.
        web.evaluateJavascript("(function(){var e=new KeyboardEvent('keydown',{bubbles:true});"
            + "Object.defineProperty(e,'keyCode',{get:function(){return 461;}});document.dispatchEvent(e);})()", null);
    }

    @Override
    protected void onDestroy() {
        if (node != null) node.destroy();
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
