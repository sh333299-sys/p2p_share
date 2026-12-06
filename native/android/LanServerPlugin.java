package com.shivam.p2pshare;

import android.content.ContentResolver;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.PowerManager;
import android.provider.OpenableColumns;
import android.util.Log;
import android.view.WindowManager;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Fast-mode local HTTP server.
 *
 * WebRTC data channels are capped by the SCTP window divided by the RTT, and
 * when a phone is itself the Wi-Fi hotspot Android routes the app over mobile
 * data, which is why the same transfer used to sit at ~40 Mbps with ~85 ms RTT.
 * This server listens on every interface (including the hotspot AP address)
 * and streams file bytes over plain TCP, where the window scales with the link.
 *
 * Ordered, chunked protocol is unnecessary here: one HTTP GET per file, with
 * Content-Length, lets the receiving browser write straight to disk at Wi-Fi
 * speed and lets Android read straight from the picked content:// URI, so a
 * 500 GB file is never copied or loaded into memory.
 */
@CapacitorPlugin(name = "LanServer")
public class LanServerPlugin extends Plugin {

    private static final String TAG = "LanServer";
    private static final int DEFAULT_PORT = 8080;
    private static final int PORT_TRIES = 20;
    private static final int REQUEST_TIMEOUT_MS = 20000;
    private static final int COPY_BUFFER = 1024 * 1024;
    private static final int SEND_BUFFER = 2 * 1024 * 1024;

    private static final class Entry {

        final String id;
        final String name;
        final long size;
        final String mimeType;
        final String uri;
        final AtomicLong sent = new AtomicLong(0);

        Entry(String id, String name, long size, String mimeType, String uri) {
            this.id = id;
            this.name = name;
            this.size = size;
            this.mimeType = mimeType;
            this.uri = uri;
        }
    }

    private final Object lock = new Object();
    private final AtomicLong totalSent = new AtomicLong(0);

    private volatile boolean running = false;
    private volatile int port = 0;
    private volatile String token = "";
    private ServerSocket serverSocket;
    private Thread acceptThread;
    private ExecutorService clientPool;
    private List<Entry> entries = new ArrayList<>();
    private PowerManager.WakeLock wakeLock;

    // ------------------------------------------------------------------ API

    @PluginMethod
    public void start(PluginCall call) {
        JSArray files = call.getArray("files");
        if (files == null || files.length() == 0) {
            call.reject("No files supplied");
            return;
        }

        List<Entry> parsed = new ArrayList<>();
        try {
            for (int i = 0; i < files.length(); i++) {
                JSONObject raw = files.getJSONObject(i);
                String uri = raw.optString("uri", "");
                if (uri == null || uri.isEmpty()) {
                    call.reject("File " + i + " has no readable uri");
                    return;
                }
                parsed.add(
                    new Entry(
                        raw.optString("id", "f" + i),
                        raw.optString("name", "file-" + i),
                        raw.optLong("size", 0L),
                        raw.optString("mimeType", "application/octet-stream"),
                        uri
                    )
                );
            }
        } catch (Exception e) {
            call.reject("Invalid file list: " + e.getMessage());
            return;
        }

        stopServer();

        Integer requestedPort = call.getInt("port");
        int startPort = requestedPort == null || requestedPort <= 0 ? DEFAULT_PORT : requestedPort;
        ServerSocket socket = null;
        int boundPort = 0;
        for (int p = startPort; p < startPort + PORT_TRIES; p++) {
            try {
                ServerSocket candidate = new ServerSocket();
                candidate.setReuseAddress(true);
                candidate.bind(new InetSocketAddress("0.0.0.0", p));
                socket = candidate;
                boundPort = p;
                break;
            } catch (Exception e) {
                Log.w(TAG, "Port " + p + " unavailable: " + e.getMessage());
            }
        }
        if (socket == null) {
            call.reject("Could not open a local port");
            return;
        }

        synchronized (lock) {
            serverSocket = socket;
            entries = parsed;
            port = boundPort;
            token = Long.toHexString(System.nanoTime()) + Long.toHexString(Double.doubleToLongBits(Math.random()));
            totalSent.set(0);
            clientPool = Executors.newCachedThreadPool();
            running = true;
        }

        acquireWakeLock();
        keepScreenOn(true);
        startAcceptLoop(socket);
        Log.i(TAG, "Listening on " + boundPort + " with " + parsed.size() + " file(s)");
        call.resolve(buildStatus());
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopServer();
        call.resolve(buildStatus());
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(buildStatus());
    }

    @Override
    protected void handleOnDestroy() {
        stopServer();
    }

    // ----------------------------------------------------------- lifecycle

    private void stopServer() {
        ServerSocket socket;
        ExecutorService pool;
        synchronized (lock) {
            running = false;
            socket = serverSocket;
            serverSocket = null;
            pool = clientPool;
            clientPool = null;
        }
        try {
            if (socket != null) socket.close();
        } catch (Exception ignored) {}
        if (pool != null) pool.shutdownNow();
        releaseWakeLock();
        keepScreenOn(false);
    }

    private void startAcceptLoop(final ServerSocket socket) {
        Thread thread = new Thread(
            new Runnable() {
                @Override
                public void run() {
                    while (running && !socket.isClosed()) {
                        try {
                            final Socket client = socket.accept();
                            client.setSoTimeout(REQUEST_TIMEOUT_MS);
                            try {
                                // Bulk transfer: keep a generous send buffer and
                                // never let Nagle pace 256 KB writes.
                                client.setSendBufferSize(SEND_BUFFER);
                                client.setTcpNoDelay(true);
                            } catch (Exception ignored) {}
                            ExecutorService pool;
                            synchronized (lock) {
                                pool = clientPool;
                            }
                            if (pool == null) {
                                client.close();
                                continue;
                            }
                            pool.execute(
                                new Runnable() {
                                    @Override
                                    public void run() {
                                        handleClient(client);
                                    }
                                }
                            );
                        } catch (Exception e) {
                            if (running) Log.w(TAG, "accept failed: " + e.getMessage());
                        }
                    }
                }
            },
            "LanServerAccept"
        );
        thread.setDaemon(true);
        acceptThread = thread;
        thread.start();
    }

    private void acquireWakeLock() {
        try {
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            if (pm == null) return;
            releaseWakeLock();
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "P2PShare:LanServer");
            wakeLock.setReferenceCounted(false);
            wakeLock.acquire();
        } catch (Exception e) {
            Log.w(TAG, "wake lock failed: " + e.getMessage());
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        } catch (Exception ignored) {}
        wakeLock = null;
    }

    private void keepScreenOn(final boolean on) {
        try {
            if (getActivity() == null) return;
            getActivity().runOnUiThread(
                new Runnable() {
                    @Override
                    public void run() {
                        try {
                            if (on) {
                                getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                            } else {
                                getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                            }
                        } catch (Exception ignored) {}
                    }
                }
            );
        } catch (Exception ignored) {}
    }

    // --------------------------------------------------------------- HTTP

    private void handleClient(Socket socket) {
        try {
            InputStream in = new BufferedInputStream(socket.getInputStream());
            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.ROOT);
            String rawPath = parts[1];

            // Drain headers (the body is not used: only GET/HEAD are served).
            int headerBytes = 0;
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                headerBytes += line.length();
                if (headerBytes > 16384) return;
            }

            String path = rawPath;
            String query = "";
            int question = path.indexOf('?');
            if (question >= 0) {
                query = path.substring(question + 1);
                path = path.substring(0, question);
            }

            if ("/".equals(path)) {
                writeText(socket, 200, "text/html; charset=utf-8", landingPage());
                return;
            }

            String prefix = "/" + token;
            if (!path.startsWith(prefix)) {
                writeText(socket, 404, "text/plain; charset=utf-8", "Open the link shown in the P2P Share app.");
                return;
            }

            String rest = path.substring(prefix.length());
            if (rest.isEmpty()) {
                // Relative links (status, f/<id>) need the trailing slash; browsers
                // would otherwise resolve them one level up and 404.
                writeRedirect(socket, prefix + "/");
            } else if ("/".equals(rest)) {
                writeText(socket, 200, "text/html; charset=utf-8", sharePage());
            } else if ("/status".equals(rest)) {
                writeText(socket, 200, "application/json; charset=utf-8", buildStatus().toString());
            } else if ("/health".equals(rest)) {
                writeText(socket, 200, "text/plain; charset=utf-8", "ok");
            } else if (rest.startsWith("/f/")) {
                serveFile(socket, method, rest.substring(3));
            } else if (rest.startsWith("/speedtest")) {
                serveSpeedTest(socket, method, parseMegabytes(query));
            } else if (rest.startsWith("/filetest")) {
                serveFileTest(socket, query);
            } else {
                writeText(socket, 404, "text/plain; charset=utf-8", "Not found");
            }
        } catch (Exception e) {
            // Clients routinely close a download early; nothing to report.
        } finally {
            try {
                socket.close();
            } catch (Exception ignored) {}
        }
    }

    private void serveFile(Socket socket, String method, String id) throws IOException {
        Entry entry = null;
        synchronized (lock) {
            for (Entry e : entries) {
                if (e.id.equals(id)) {
                    entry = e;
                    break;
                }
            }
        }
        if (entry == null) {
            writeText(socket, 404, "text/plain; charset=utf-8", "File not found");
            return;
        }

        long size = entry.size;
        if (size <= 0) size = resolveSize(entry.uri);

        OutputStream out = socket.getOutputStream();
        if ("HEAD".equals(method)) {
            writeHead(out, 200, "OK", entry.mimeType, size, entry.name);
            return;
        }

        InputStream data;
        try {
            data = openStream(entry.uri);
        } catch (Exception e) {
            writeText(socket, 500, "text/plain; charset=utf-8", "Cannot open file: " + e.getMessage());
            return;
        }
        if (data == null) {
            writeText(socket, 500, "text/plain; charset=utf-8", "Cannot open file");
            return;
        }

        writeHead(out, 200, "OK", entry.mimeType, size, entry.name);
        byte[] buffer = new byte[COPY_BUFFER];
        long written = 0;
        try {
            int read;
            while ((read = data.read(buffer)) != -1) {
                out.write(buffer, 0, read);
                written += read;
                entry.sent.addAndGet(read);
                totalSent.addAndGet(read);
                if (size > 0 && written >= size) break;
            }
            out.flush();
        } catch (IOException e) {
            // Browser cancelled the download or the socket died mid-file.
        } finally {
            try {
                data.close();
            } catch (Exception ignored) {}
        }
    }

    /**
     * Raw TCP throughput probe. The bytes are generated in memory, so this
     * measures the hotspot link alone; if this is fast but a real file is not,
     * the bottleneck is the file's content provider (for example a file that
     * is still stored in the cloud and gets fetched through mobile data).
     */
    private void serveSpeedTest(Socket socket, String method, int megabytes) throws IOException {
        long total = (long) megabytes * 1024L * 1024L;
        OutputStream out = new BufferedOutputStream(socket.getOutputStream(), 256 * 1024);
        writeHead(out, 200, "OK", "application/octet-stream", total, "speedtest.bin");
        if ("HEAD".equals(method)) {
            out.flush();
            return;
        }
        byte[] chunk = new byte[64 * 1024];
        long written = 0;
        try {
            while (written < total) {
                int size = (int) Math.min(chunk.length, total - written);
                out.write(chunk, 0, size);
                written += size;
            }
            out.flush();
        } catch (IOException e) {
            // The browser stopped the test early.
        }
    }

    /**
     * Reads the picked file on the phone for up to a few seconds, without any
     * network traffic. A cloud-backed pick (Drive, a non-downloaded photo) has
     * to be fetched through mobile data first, so its read speed explains a
     * download that is slower than the raw link test.
     */
    private void serveFileTest(Socket socket, String query) throws IOException {
        Entry entry = null;
        synchronized (lock) {
            for (Entry candidate : entries) {
                if (entry == null || candidate.size > entry.size) entry = candidate;
            }
        }
        if (entry == null) {
            writeText(socket, 404, "application/json; charset=utf-8", "{\"error\":\"no file\"}");
            return;
        }

        long limit = (long) parseMegabytes(query) * 1024L * 1024L;
        long started = System.nanoTime();
        long readTotal = 0;
        String error = null;
        InputStream data = null;
        try {
            data = openStream(entry.uri);
            byte[] buffer = new byte[COPY_BUFFER];
            while (readTotal < limit) {
                int count = data.read(buffer, 0, (int) Math.min(buffer.length, limit - readTotal));
                if (count <= 0) break;
                readTotal += count;
                if (System.nanoTime() - started > 12000000000L) break;
            }
        } catch (Exception e) {
            error = String.valueOf(e.getMessage());
        } finally {
            if (data != null) {
                try {
                    data.close();
                } catch (Exception ignored) {}
            }
        }

        double seconds = Math.max(0.001, (System.nanoTime() - started) / 1e9);
        JSObject result = new JSObject();
        if (error != null) result.put("error", error);
        result.put("bytes", readTotal);
        result.put("seconds", Math.round(seconds * 1000.0) / 1000.0);
        result.put("mbps", Math.round((readTotal / 1048576.0) / seconds * 10.0) / 10.0);
        result.put("size", entry.size);
        writeText(socket, 200, "application/json; charset=utf-8", result.toString());
    }

    private static int parseMegabytes(String query) {
        int megabytes = 32;
        if (query != null) {
            for (String pair : query.split("&")) {
                int equals = pair.indexOf('=');
                if (equals <= 0) continue;
                if (!"mb".equals(pair.substring(0, equals))) continue;
                try {
                    megabytes = Integer.parseInt(pair.substring(equals + 1));
                } catch (NumberFormatException ignored) {}
            }
        }
        return Math.max(1, Math.min(512, megabytes));
    }

    private InputStream openStream(String uri) throws IOException {
        if (uri.startsWith("content://")) {
            return getContext().getContentResolver().openInputStream(Uri.parse(uri));
        }
        if (uri.startsWith("file://")) {
            return new FileInputStream(new File(Uri.parse(uri).getPath()));
        }
        return new FileInputStream(new File(uri));
    }

    private long resolveSize(String uri) {
        ContentResolver resolver = getContext().getContentResolver();
        if (uri.startsWith("content://")) {
            Cursor cursor = null;
            try {
                cursor = resolver.query(Uri.parse(uri), new String[] { OpenableColumns.SIZE }, null, null, null);
                if (cursor != null && cursor.moveToFirst()) {
                    long value = cursor.getLong(0);
                    if (value > 0) return value;
                }
            } catch (Exception ignored) {
            } finally {
                if (cursor != null) {
                    try {
                        cursor.close();
                    } catch (Exception ignored) {}
                }
            }
            return -1;
        }
        try {
            File file = uri.startsWith("file://") ? new File(Uri.parse(uri).getPath()) : new File(uri);
            if (file.exists()) return file.length();
        } catch (Exception ignored) {}
        return -1;
    }

    private void writeHead(OutputStream out, int code, String reason, String contentType, long contentLength, String filename)
        throws IOException {
        StringBuilder head = new StringBuilder(320);
        head.append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n");
        head.append("Content-Type: ").append(contentType == null ? "application/octet-stream" : contentType).append("\r\n");
        if (contentLength >= 0) head.append("Content-Length: ").append(contentLength).append("\r\n");
        head.append("Accept-Ranges: none\r\n");
        head.append("Cache-Control: no-store\r\n");
        head.append("X-Content-Type-Options: nosniff\r\n");
        head.append("Connection: close\r\n");
        if (filename != null) {
            String ascii = filename.replaceAll("[^\\x20-\\x7E]", "_").replace("\"", "");
            head.append("Content-Disposition: attachment; filename=\"").append(ascii).append("\"; filename*=UTF-8''");
            head.append(URLEncoder.encode(filename, "UTF-8").replace("+", "%20")).append("\r\n");
        }
        head.append("\r\n");
        out.write(head.toString().getBytes(StandardCharsets.US_ASCII));
    }

    private void writeRedirect(Socket socket, String location) throws IOException {
        StringBuilder head = new StringBuilder(128);
        head.append("HTTP/1.1 302 Found\r\n");
        head.append("Location: ").append(location).append("\r\n");
        head.append("Content-Length: 0\r\n");
        head.append("Connection: close\r\n\r\n");
        OutputStream out = socket.getOutputStream();
        out.write(head.toString().getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private void writeText(Socket socket, int code, String contentType, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        OutputStream out = socket.getOutputStream();
        writeHead(out, code, reason(code), contentType, bytes.length, null);
        out.write(bytes);
        out.flush();
    }

    private static String reason(int code) {
        switch (code) {
            case 200:
                return "OK";
            case 404:
                return "Not Found";
            case 500:
                return "Internal Server Error";
            default:
                return "OK";
        }
    }

    private static String readLine(InputStream in) throws IOException {
        StringBuilder line = new StringBuilder(128);
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') break;
            if (c != '\r') line.append((char) c);
            if (line.length() > 8192) throw new IOException("Request line too long");
        }
        if (c == -1 && line.length() == 0) return null;
        return line.toString();
    }

    // ------------------------------------------------------------- status

    private JSObject buildStatus() {
        JSObject status = new JSObject();
        status.put("running", running);
        status.put("port", port);

        List<Addr> addresses = collectAddresses();
        List<String> urls = buildUrls(addresses);
        status.put("url", urls.isEmpty() ? "" : urls.get(0));
        status.put("urls", new JSArray(urls));
        status.put("links", buildLinks(addresses));

        List<JSObject> files = new ArrayList<>();
        long total = 0;
        synchronized (lock) {
            for (Entry entry : entries) {
                JSObject file = new JSObject();
                file.put("id", entry.id);
                file.put("name", entry.name);
                file.put("size", entry.size);
                file.put("sent", entry.sent.get());
                files.add(file);
                total += entry.size;
            }
        }
        status.put("files", new JSArray(files));
        status.put("totalBytes", total);
        status.put("sentBytes", totalSent.get());
        return status;
    }

    private static final class Addr {

        final String host;
        final String iface;
        final int score;

        Addr(String host, String iface, int score) {
            this.host = host;
            this.iface = iface;
            this.score = score;
        }
    }

    private List<String> buildUrls(List<Addr> addresses) {
        List<String> urls = new ArrayList<>();
        if (port <= 0 || token == null || token.isEmpty()) return urls;
        for (Addr address : addresses) urls.add(buildUrl(address));
        return urls;
    }

    private String buildUrl(Addr address) {
        return "http://" + address.host + ":" + port + "/" + token + "/";
    }

    /** Same addresses as `urls`, plus the interface name and a friendly kind. */
    private JSArray buildLinks(List<Addr> addresses) {
        JSArray links = new JSArray();
        if (port <= 0 || token == null || token.isEmpty()) return links;
        for (Addr address : addresses) {
            JSObject link = new JSObject();
            link.put("url", buildUrl(address));
            link.put("ip", address.host);
            link.put("iface", address.iface);
            link.put("kind", kind(address.iface));
            links.put(link);
        }
        return links;
    }

    private static String kind(String name) {
        if (isUsb(name)) return "usb";
        if (isHotspot(name)) return "hotspot";
        if (name.startsWith("wlan")) return "wifi";
        if (name.startsWith("eth")) return "ethernet";
        return "lan";
    }

    /**
     * Every private IPv4 that could reach the phone. The hotspot AP interface
     * is ranked first because the laptop is normally connected to that network;
     * cellular interfaces are excluded so the QR never points at a public
     * carrier address.
     */
    private List<Addr> collectAddresses() {
        final List<Addr> found = new ArrayList<>();
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                NetworkInterface networkInterface = interfaces.nextElement();
                try {
                    if (!networkInterface.isUp() || networkInterface.isLoopback() || networkInterface.isVirtual()) continue;
                    String name = networkInterface.getName() == null ? "" : networkInterface.getName().toLowerCase(Locale.ROOT);
                    if (isCellular(name) || name.startsWith("dummy") || name.startsWith("tun") || name.startsWith("p2p")) continue;

                    for (InterfaceAddress interfaceAddress : networkInterface.getInterfaceAddresses()) {
                        InetAddress address = interfaceAddress.getAddress();
                        if (!(address instanceof Inet4Address)) continue;
                        if (address.isLoopbackAddress() || address.isLinkLocalAddress()) continue;
                        String host = address.getHostAddress();
                        if (host == null || host.isEmpty() || "0.0.0.0".equals(host)) continue;
                        int score = score(name, host);
                        if (score <= 0) continue;
                        found.add(new Addr(host, name, score));
                    }
                } catch (Exception ignored) {}
            }
        } catch (Exception ignored) {}

        // Stable, highest first; then drop duplicate hosts keeping the best entry.
        java.util.Collections.sort(
            found,
            new java.util.Comparator<Addr>() {
                @Override
                public int compare(Addr a, Addr b) {
                    return Integer.compare(b.score, a.score);
                }
            }
        );

        List<Addr> ordered = new ArrayList<>();
        for (Addr address : found) {
            boolean duplicate = false;
            for (Addr kept : ordered) {
                if (kept.host.equals(address.host)) {
                    duplicate = true;
                    break;
                }
            }
            if (!duplicate) ordered.add(address);
        }
        return ordered;
    }

    private static boolean isCellular(String name) {
        return (
            name.startsWith("rmnet") ||
            name.startsWith("ccmni") ||
            name.startsWith("wwan") ||
            name.startsWith("pdp") ||
            name.startsWith("dun") ||
            name.startsWith("clat") ||
            name.startsWith("v4-")
        );
    }

    private static boolean isHotspot(String name) {
        return (
            name.startsWith("ap") ||
            name.startsWith("softap") ||
            name.startsWith("swlan") ||
            name.startsWith("tether") ||
            "wlan1".equals(name)
        );
    }

    private static boolean isUsb(String name) {
        return name.startsWith("rndis") || name.startsWith("usb");
    }

    private static int score(String name, String ip) {
        if (isHotspot(name)) return 300;
        if (isUsb(name)) return 295;
        if ("wlan0".equals(name) || name.startsWith("wlan")) return 290;
        if (name.startsWith("eth")) return 280;
        if (isRfc1918(ip)) return 200;
        if (isCgnat(ip)) return 0;
        return 100;
    }

    private static boolean isRfc1918(String ip) {
        String[] parts = ip.split("\\.");
        if (parts.length != 4) return false;
        try {
            int a = Integer.parseInt(parts[0]);
            int b = Integer.parseInt(parts[1]);
            return a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168);
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private static boolean isCgnat(String ip) {
        String[] parts = ip.split("\\.");
        if (parts.length != 4) return false;
        try {
            int a = Integer.parseInt(parts[0]);
            int b = Integer.parseInt(parts[1]);
            return a == 100 && b >= 64 && b <= 127;
        } catch (NumberFormatException e) {
            return false;
        }
    }

    // --------------------------------------------------------------- pages

    private String landingPage() {
        return (
            "<!doctype html><html><head><meta charset=\"utf-8\">" +
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
            "<title>P2P Share</title></head>" +
            "<body style=\"font-family:system-ui,sans-serif;background:#0b1220;color:#e5e7eb;padding:24px\">" +
            "<h1>P2P Share is running</h1>" +
            "<p>Open the link or QR code shown in the sender app to download the files.</p>" +
            "</body></html>"
        );
    }

    private String sharePage() {
        return (
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
            "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
            "<title>P2P Share</title><style>" +
            ":root{color-scheme:dark}*{box-sizing:border-box}" +
            "body{margin:0;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;background:#0b1220;color:#e5e7eb}" +
            ".wrap{max-width:720px;margin:0 auto;padding:24px 18px 60px}" +
            "h1{font-size:22px;margin:0 0 4px}.muted{color:#94a3b8;font-size:13px}" +
            ".card{background:#111a2e;border:1px solid #1f2a44;border-radius:14px;padding:16px;margin-top:16px}" +
            ".row{display:flex;align-items:center;justify-content:space-between;gap:12px}" +
            ".file{padding:12px 0;border-bottom:1px solid #1f2a44}.file:last-child{border-bottom:none}" +
            ".name{font-weight:600;word-break:break-word}.size{color:#94a3b8;font-size:12px}" +
            ".bar{height:6px;background:#1f2a44;border-radius:999px;overflow:hidden;margin-top:8px}" +
            ".bar>i{display:block;height:100%;background:#22c55e;width:0%;transition:width .25s}" +
            "a.dl{display:inline-block;margin-top:10px;background:#2563eb;color:#fff;text-decoration:none;padding:8px 14px;border-radius:10px;font-size:14px;font-weight:600}" +
            ".total{font-size:14px}.speed{color:#86efac}" +
            "button.test{background:#2563eb;color:#fff;border:0;padding:8px 14px;border-radius:10px;font-size:13px;font-weight:600;cursor:pointer}" +
            ".hint{margin-top:18px;font-size:12px;color:#94a3b8;line-height:1.5}" +
            "</style></head><body><div class=\"wrap\">" +
            "<h1>P2P Share</h1><div class=\"muted\">Fast Wi-Fi transfer — files stay on this network.</div>" +
            "<div class=\"card\"><div class=\"row\"><span class=\"total\">Total</span><span class=\"total\" id=\"total\">…</span></div>" +
            "<div class=\"row\" style=\"margin-top:6px\"><span class=\"muted\">Delivered</span><span class=\"muted speed\" id=\"speed\">0.0 MB/s</span></div>" +
            "<div class=\"bar\"><i id=\"totalbar\"></i></div></div>" +
            "<div class=\"card\"><div class=\"row\"><span class=\"total\">Link test</span><button class=\"test\" id=\"spd\">Test speed</button></div>" +
            "<div class=\"muted\" id=\"spdout\" style=\"margin-top:8px\">Checks raw TCP speed to this phone (does not read the files).</div>" +
            "<div class=\"row\" style=\"margin-top:14px\"><span class=\"total\">File read</span><button class=\"test\" id=\"ftd\">Test file</button></div>" +
            "<div class=\"muted\" id=\"ftdout\" style=\"margin-top:8px\">Reads the first picked file on the phone (no network).</div></div>" +
            "<div class=\"card\" id=\"list\"><div class=\"muted\">Loading files…</div></div>" +
            "<div class=\"hint\">Keep the sender app open. Tap a file to download. If the link test is fast but files are slow, the file is cloud-backed — pick one stored on the phone.</div>" +
            "</div><script>" +
            "var built=false,lastBytes=0,lastTime=0;" +
            "function fmt(n){if(!n)return '0 B';var u=['B','KB','MB','GB','TB'],i=Math.floor(Math.log(n)/Math.log(1024));return (n/Math.pow(1024,i)).toFixed(i?1:0)+' '+u[i]}" +
            "function render(s){var list=document.getElementById('list');if(!built){list.innerHTML='';s.files.forEach(function(f){var d=document.createElement('div');d.className='file';" +
            "var r=document.createElement('div');r.className='row';var a=document.createElement('div');" +
            "var nm=document.createElement('div');nm.className='name';nm.textContent=f.name;var sz=document.createElement('div');sz.className='size';sz.textContent=fmt(f.size);" +
            "a.appendChild(nm);a.appendChild(sz);r.appendChild(a);" +
            "var link=document.createElement('a');link.className='dl';link.href='f/'+encodeURIComponent(f.id);link.textContent='Download';r.appendChild(link);" +
            "d.appendChild(r);var bar=document.createElement('div');bar.className='bar';var fill=document.createElement('i');fill.id='b_'+f.id;bar.appendChild(fill);d.appendChild(bar);list.appendChild(d);});built=true;}" +
            "document.getElementById('total').textContent=fmt(s.totalBytes);" +
            "s.files.forEach(function(f){var b=document.getElementById('b_'+f.id);if(b)b.style.width=(f.size?Math.min(100,f.sent/f.size*100):0)+'%';});" +
            "var now=Date.now();if(lastTime){var dt=(now-lastTime)/1000;if(dt>0){var mb=(s.sentBytes-lastBytes)/1048576/dt;document.getElementById('speed').textContent=(mb>0?mb.toFixed(1):'0.0')+' MB/s';}}" +
            "lastBytes=s.sentBytes;lastTime=now;" +
            "document.getElementById('totalbar').style.width=(s.totalBytes?Math.min(100,s.sentBytes/s.totalBytes*100):0)+'%';}" +
            "function poll(){fetch('status',{cache:'no-store'}).then(function(r){return r.json()}).then(render).catch(function(){}).then(function(){setTimeout(poll,1000)});}" +
            "var spdTesting=false;" +
            "function testSpeed(){if(spdTesting)return;spdTesting=true;var out=document.getElementById('spdout');out.textContent='Testing…';var total=0,t0=Date.now(),last=0;" +
            "fetch('speedtest?mb=24',{cache:'no-store'}).then(function(r){if(!r.body||!r.body.getReader)throw new Error('stream unsupported');var rd=r.body.getReader();" +
            "function pump(){return rd.read().then(function(res){if(res.done){spdTesting=false;var sec=Math.max(0.2,(Date.now()-t0)/1000);out.textContent='Link: '+(total/1048576/sec).toFixed(1)+' MB/s ('+(total/1048576).toFixed(0)+' MB in '+sec.toFixed(1)+'s)';return;}" +
            "total+=res.value.length;var now=Date.now();if(now-last>=300){last=now;out.textContent='Link: '+(total/1048576/(Math.max(0.2,(now-t0)/1000))).toFixed(1)+' MB/s';}" +
            "return pump();});}" +
            "return pump();}).catch(function(e){spdTesting=false;out.textContent='Speed test unavailable: '+(e&&e.message||e);});}" +
            "document.getElementById('spd').onclick=testSpeed;" +
            "var ftdTesting=false;" +
            "function testFile(){if(ftdTesting)return;ftdTesting=true;var out=document.getElementById('ftdout');out.textContent='Reading…';" +
            "fetch('filetest?mb=16',{cache:'no-store'}).then(function(r){return r.json()}).then(function(j){ftdTesting=false;if(j.error){out.textContent='File test failed: '+j.error;return;}var speed=Number(j.mbps);var label=speed>=100?'fast (local storage)':speed.toFixed(1)+' MB/s';out.textContent='File: '+label+' ('+Math.round(j.bytes/1048576)+' MB in '+j.seconds+'s)';}).catch(function(e){ftdTesting=false;out.textContent='File test unavailable: '+(e&&e.message||e);});}" +
            "document.getElementById('ftd').onclick=testFile;" +
            "poll();</script></body></html>"
        );
    }
}
