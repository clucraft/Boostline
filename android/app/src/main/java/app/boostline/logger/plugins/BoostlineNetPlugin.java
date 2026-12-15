package app.boostline.logger.plugins;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.UnknownHostException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native networking plugin for the vehicle connection (HSFZ to the ENET gateway).
 * Mirrors the iOS BoostlineNetPlugin interface for Capacitor.
 *
 * Socket data crosses the bridge base64-encoded.
 * Supports:
 *   - TCP sockets for HSFZ (port 6801)
 *   - UDP sockets for BMW gateway discovery (port 6811)
 *   - Network interface enumeration (WiFi, USB Ethernet, loopback)
 */
@CapacitorPlugin(name = "BoostlineNet")
public class BoostlineNetPlugin extends Plugin {

    private final ExecutorService executor = Executors.newCachedThreadPool();
    // All connection state is accessed from the executor only.
    private final Map<String, TcpConnection> tcpConnections = new ConcurrentHashMap<>();
    private final Map<String, UdpConnection> udpConnections = new ConcurrentHashMap<>();

    @PluginMethod
    public void tcpConnect(PluginCall call) {
        String host = call.getString("host");
        Integer port = call.getInt("port");
        Integer timeoutMs = call.getInt("timeoutMs", 5000);

        if (host == null || host.isEmpty()) {
            call.reject("host is required");
            return;
        }
        if (port == null) {
            call.reject("port is required");
            return;
        }

        final String id = java.util.UUID.randomUUID().toString();

        // Run socket operations off the bridge thread
        executor.execute(() -> {
            try {
                Socket socket = new Socket();
                socket.setTcpNoDelay(true);
                socket.setKeepAlive(true);
                socket.setSoTimeout(timeoutMs);

                // Connect with timeout
                SocketAddress address = new java.net.InetSocketAddress(InetAddress.getByName(host), port);
                socket.connect(address, timeoutMs);

                TcpConnection conn = new TcpConnection(id, socket);
                tcpConnections.put(id, conn);

                // Start receiver in background
                startTcpReceiver(conn);

                call.resolve(new JSObject().put("id", id));
            } catch (UnknownHostException e) {
                call.reject("Unknown host: " + host, "ENOTFOUND");
            } catch (java.net.SocketTimeoutException e) {
                call.reject("Connection timed out to " + host + ":" + port, "ETIMEDOUT");
            } catch (IOException e) {
                call.reject("Cannot connect to " + host + ":" + port + ": " + e.getMessage(), mapErrorCode(e));
            }
        });
    }

    @PluginMethod
    public void tcpWrite(PluginCall call) {
        String id = call.getString("id");
        String base64 = call.getString("data");

        if (id == null || id.isEmpty()) {
            call.reject("id is required");
            return;
        }
        if (base64 == null || base64.isEmpty()) {
            call.reject("data is required");
            return;
        }

        byte[] data = android.util.Base64.decode(base64, android.util.Base64.NO_WRAP);

        TcpConnection conn = tcpConnections.get(id);
        if (conn == null || conn.getSocket() == null || conn.getSocket().isClosed()) {
            call.reject("Socket is closed", "EPIPE");
            return;
        }

        executor.execute(() -> {
            try {
                conn.getSocket().getOutputStream().write(data);
                conn.getSocket().getOutputStream().flush();
                call.resolve();
            } catch (IOException e) {
                call.reject(e.getMessage(), mapErrorCode(e));
            }
        });
    }

    @PluginMethod
    public void tcpClose(PluginCall call) {
        String id = call.getString("id");

        if (id == null || id.isEmpty()) {
            call.reject("id is required");
            return;
        }

        TcpConnection conn = tcpConnections.remove(id);
        if (conn != null) {
            conn.close();
        }
        call.resolve();
    }

    @PluginMethod
    public void udpBind(PluginCall call) {
        Integer port = call.getInt("port", 0);

        if (port == null) {
            call.reject("port is required");
            return;
        }

        final String id = java.util.UUID.randomUUID().toString();

        executor.execute(() -> {
            try {
                java.net.DatagramSocket socket = new java.net.DatagramSocket(port);
                socket.setBroadcast(true);
                socket.setSoTimeout(0); // Non-blocking, we poll

                UdpConnection conn = new UdpConnection(id, socket);
                udpConnections.put(id, conn);

                startUdpReceiver(conn);

                call.resolve(new JSObject().put("id", id));
            } catch (IOException e) {
                call.reject("Cannot bind UDP socket: " + e.getMessage(), "EADDRINUSE");
            }
        });
    }

    @PluginMethod
    public void udpSend(PluginCall call) {
        String id = call.getString("id");
        String base64 = call.getString("data");
        String host = call.getString("host");
        Integer port = call.getInt("port");

        if (id == null || host == null || port == null) {
            call.reject("id, host, and port are required");
            return;
        }

        byte[] data = android.util.Base64.decode(base64, android.util.Base64.NO_WRAP);

        UdpConnection conn = udpConnections.get(id);
        if (conn == null || conn.getSocket() == null || conn.getSocket().isClosed()) {
            call.reject("UDP socket is closed", "EPIPE");
            return;
        }

        try {
            java.net.DatagramPacket packet = new java.net.DatagramPacket(
                data, data.length, InetAddress.getByName(host), port);
            conn.getSocket().send(packet);
            call.resolve();
        } catch (IOException e) {
            call.reject(e.getMessage(), mapErrorCode(e));
        }
    }

    @PluginMethod
    public void udpClose(PluginCall call) {
        String id = call.getString("id");

        if (id == null || id.isEmpty()) {
            call.reject("id is required");
            return;
        }

        UdpConnection conn = udpConnections.remove(id);
        if (conn != null) {
            conn.close();
        }
        call.resolve();
    }

    /** Interface names considered part of the vehicle network (WiFi, wired, USB Ethernet, loopback). */
    private static final String INTERFACE_NAME_PATTERN = "^(wlan|swlan|en|eth|usb|lo)\\w*$";

    @PluginMethod
    public void interfaces(PluginCall call) {
        List<JSObject> list = new ArrayList<>();
        int seen = 0;
        int total = 0;

        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            List<NetworkInterface> all = interfaces != null ? Collections.list(interfaces) : Collections.emptyList();
            total = all.size();
            for (NetworkInterface iface : all) {
                // Only IPv4 interfaces: WiFi (wlan0/swlan0/en0...), wired (eth0, usb0) or loopback.
                // Cellular (rmnet*, pdp_ip*, ccmni*) and VPN (utun*, tun*, tap*) are excluded.
                String name = iface.getName();
                if (!name.matches(INTERFACE_NAME_PATTERN)) {
                    continue;
                }
                seen++;
                try {
                    for (java.net.InterfaceAddress addrInfo : iface.getInterfaceAddresses()) {
                        java.net.InetAddress addr = addrInfo.getAddress();
                        if (addr instanceof java.net.Inet4Address) {
                            list.add(interfaceEntry(name, addr.getHostAddress(),
                                    addrInfo.getNetworkPrefixLength(), iface.isLoopback()));
                        }
                    }
                } catch (Exception e) {
                    android.util.Log.w("BoostlineNet", "interfaces: cannot read addresses of " + name + ": " + e.getMessage());
                }
            }
        } catch (Exception e) {
            // Log but don't fail
            android.util.Log.w("BoostlineNet", "Error enumerating network interfaces: " + e.getMessage());
        }

        // Fallback: some devices only report the active network through ConnectivityManager.
        if (list.isEmpty()) {
            try {
                android.net.ConnectivityManager cm =
                        (android.net.ConnectivityManager) getContext().getSystemService(android.content.Context.CONNECTIVITY_SERVICE);
                if (cm != null) {
                    for (android.net.Network network : cm.getAllNetworks()) {
                        android.net.LinkProperties props = cm.getLinkProperties(network);
                        if (props == null) continue;
                        String ifaceName = props.getInterfaceName();
                        if (ifaceName == null || !ifaceName.matches(INTERFACE_NAME_PATTERN)) continue;
                        for (android.net.LinkAddress linkAddr : props.getLinkAddresses()) {
                            java.net.InetAddress addr = linkAddr.getAddress();
                            if (addr instanceof java.net.Inet4Address) {
                                list.add(interfaceEntry(ifaceName, addr.getHostAddress(),
                                        linkAddr.getPrefixLength(), false));
                            }
                        }
                    }
                }
            } catch (Exception e) {
                android.util.Log.w("BoostlineNet", "ConnectivityManager fallback failed: " + e.getMessage());
            }
        }

        android.util.Log.i("BoostlineNet", "interfaces(): " + total + " total, " + seen
                + " name-matched, " + list.size() + " IPv4 entries");

        try {
            call.resolve(new JSObject().put("interfaces", list));
        } catch (Exception e) {
            call.reject("Failed to serialize interfaces: " + e.getMessage());
        }
    }

    /** Builds one interface entry; prefix is the CIDR prefix length of the address. */
    private JSObject interfaceEntry(String name, String address, int prefix, boolean internal) {
        JSObject entry = new JSObject();
        entry.put("name", name);
        entry.put("address", address);
        // Calculate netmask from CIDR prefix
        long mask = -1L << (32 - prefix);
        entry.put("netmask", formatNetmask(mask));
        entry.put("internal", internal);
        return entry;
    }

    @PluginMethod
    public void launchOptions(PluginCall call) {
        // Debug builds: allow headless tests via launch intent extras (e.g. adb shell am start
        // -n app.boostline.logger/.MainActivity --es boostline_autoconnect enet).
        JSObject opts = new JSObject();
        try {
            android.content.Intent intent = getActivity().getIntent();
            if (intent != null) {
                String autoconnect = intent.getStringExtra("boostline_autoconnect");
                if (autoconnect != null) opts.put("autoconnect", autoconnect);
                String captureSeconds = intent.getStringExtra("boostline_capture_seconds");
                if (captureSeconds != null) opts.put("captureSeconds", captureSeconds);
            }
        } catch (Exception e) {
            android.util.Log.w("BoostlineNet", "launchOptions: " + e.getMessage());
        }
        call.resolve(opts);
    }

    @PluginMethod
    public void log(PluginCall call) {
        String message = call.getString("message");
        if (message != null) {
            android.util.Log.d("BoostlineNet", message);
            call.resolve();
        } else {
            call.reject("message is required");
        }
    }

    // ------------------------------------------------------------------- Internals

    /** Start a background receiver for TCP data on this connection. */
    private void startTcpReceiver(TcpConnection conn) {
        new Thread(() -> {
            Socket socket = conn.getSocket();
            try {
                byte[] buffer = new byte[65536];
                while (!socket.isClosed() && !socket.isInputShutdown()) {
                    int bytesRead = socket.getInputStream().read(buffer);
                    if (bytesRead <= 0) {
                        break;
                    }

                    byte[] data = java.util.Arrays.copyOf(buffer, bytesRead);
                    String base64 = android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP);

                    try {
                        JSObject json = new JSObject();
                        json.put("id", conn.getId());
                        json.put("data", base64);
                        notifyListeners("tcpData", json);
                    } catch (Exception e) {
                        android.util.Log.e("BoostlineNet", "Error encoding TCP data: " + e.getMessage());
                    }
                }
            } catch (IOException e) {
                if (!socket.isClosed()) {
                    android.util.Log.d("BoostlineNet", "TCP connection " + conn.getId() + " closed: " + e.getMessage());
                }
            } finally {
                // Notify JS that the connection closed
                try {
                    JSObject json = new JSObject();
                    json.put("id", conn.getId());
                    notifyListeners("tcpClose", json);
                } catch (Exception e) {
                    // Ignore
                }
                tcpConnections.remove(conn.getId());
            }
        }).start();
    }

    /** Start a background receiver for UDP data on this connection. */
    private void startUdpReceiver(UdpConnection conn) {
        new Thread(() -> {
            java.net.DatagramSocket socket = conn.getSocket();
            byte[] buffer = new byte[65536];

            while (!socket.isClosed()) {
                java.net.DatagramPacket packet = new java.net.DatagramPacket(buffer, buffer.length);
                try {
                    socket.receive(packet);

                    if (packet.getLength() > 0) {
                        byte[] data = java.util.Arrays.copyOf(buffer, packet.getLength());
                        String base64 = android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP);

                        try {
                            JSObject json = new JSObject();
                            json.put("id", conn.getId());
                            json.put("data", base64);
                            json.put("address", packet.getAddress().getHostAddress());
                            json.put("port", packet.getPort());
                            notifyListeners("udpData", json);
                        } catch (Exception e) {
                            android.util.Log.e("BoostlineNet", "Error encoding UDP data: " + e.getMessage());
                        }
                    }
                } catch (IOException e) {
                    if (!socket.isClosed()) {
                        android.util.Log.d("BoostlineNet", "UDP connection " + conn.getId() + " error: " + e.getMessage());
                    }
                }
            }
        }).start();
    }

    /** Map Java IOException to a Node-style error code. */
    private String mapErrorCode(Exception e) {
        String msg = e.getMessage() != null ? e.getMessage().toLowerCase() : "";
        if (msg.contains("connection refused") || e instanceof java.net.ConnectException) {
            return "ECONNREFUSED";
        }
        if (e instanceof java.net.SocketTimeoutException) {
            return "ETIMEDOUT";
        }
        if (msg.contains("network is unreachable") || e instanceof java.net.NoRouteToHostException) {
            return "ENETUNREACH";
        }
        if (msg.contains("host") || e instanceof UnknownHostException) {
            return "ENOTFOUND";
        }
        if (msg.contains("connection reset")) {
            return "ECONNRESET";
        }
        if (msg.contains("broken pipe") || e instanceof java.net.SocketException) {
            return "EPIPE";
        }
        return "UNKNOWN";
    }

    /** Convert a long netmask to dotted-quad string. */
    private String formatNetmask(long mask) {
        int a = (int) ((mask >> 24) & 0xFF);
        int b = (int) ((mask >> 16) & 0xFF);
        int c = (int) ((mask >> 8) & 0xFF);
        int d = (int) (mask & 0xFF);
        return a + "." + b + "." + c + "." + d;
    }

    /** Wrapper for a TCP connection with its ID. */
    private static class TcpConnection {
        private final String id;
        private final Socket socket;

        TcpConnection(String id, Socket socket) {
            this.id = id;
            this.socket = socket;
        }

        String getId() { return id; }
        Socket getSocket() { return socket; }

        void close() {
            try { if (socket != null && !socket.isClosed()) socket.close(); } catch (IOException ignored) {}
        }
    }

    /** Wrapper for a UDP connection with its ID. */
    private static class UdpConnection {
        private final String id;
        private final java.net.DatagramSocket socket;

        UdpConnection(String id, java.net.DatagramSocket socket) {
            this.id = id;
            this.socket = socket;
        }

        String getId() { return id; }
        java.net.DatagramSocket getSocket() { return socket; }

        void close() {
            try { if (socket != null && !socket.isClosed()) socket.close(); } catch (Exception ignored) {}
        }
    }
}
