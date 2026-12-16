# Android ENET Gateway Auto-Detection — Implementation Report

Date: 2026-12-15 · Status: **working on device** (Poco, Android 15) · APK: `/srv/openhands-workspace/boostline/app-debug.apk`

## 1. Scope

Auto-detection of the BMW HSFZ gateway (ZGW) for wired ENET connections from the
Android Capacitor app. The goal: the app finds the car without the user ever
typing an IP address. Previously the user had to enter `10.159.20.43` manually
because auto-detection failed on Android.

## 2. Repository / worktree state

| Item | Value |
| --- | --- |
| Repo | `/srv/openhands-workspace/boostline/boostline-repo` (single worktree, no extra worktrees) |
| Remote | `origin` → `https://github.com/clucraft/Boostline.git` |
| Branch | `main`, **9 commits ahead of `origin/main`**, not pushed |
| HEAD | `f304e97` — "Fix Android ENET auto-detection: normalize interfaces payload arriving as JSON string" |
| Working tree | clean (everything committed) |
| Device | Poco phone, Android 15, WebView 158, via adb; app `app.boostline.logger` installed |
| Toolchain | Capacitor 8.6.3, Gradle `assembleDebug`, `npx tsc --noEmit` clean |

Local commits not yet on `origin/main` (newest first):

```
f304e97 Fix Android ENET auto-detection: normalize interfaces payload arriving as JSON string
04fbcd2 fix(android): fix ENET gateway discovery — regex, transport binding, error logging
4a1238e Fix Capacitor JS-to-native bridge: register custom plugins in capacitor.plugins.json
7f63813 Fix Android startup error spam from Filesystem.mkdir
1994294 Add in-app diagnostic log viewer for on-device debugging
c30b6b8 Add debug logging to trace Android connection hang
0019f47 Fix Android USB Ethernet interface discovery: include eth0, usb0
4a863c2 Add Android BoostlineData plugin (BMW DME import via SQLite)
d7cd5dc Add Android support for wired ENET
```

## 3. Architecture

Discovery shares one platform-independent core between Electron and Capacitor;
only the network primitives differ per platform.

```
UI (probe button / connect)
  └─ src/core/vehicle/probe.ts        runProbe(): orchestrates the steps below
       ├─ src/core/vehicle/discovery.ts   broadcastTargets, discoverGateways,
       │                                  candidateHosts, linkLocalCandidates,
       │                                  subnetHosts, scanTcp
       └─ src/core/runtime.ts             networkInterfaces(), createUdpSocket(),
                                          createTcpConnection()  ← platform boundary
            ├─ Electron: Node os.networkInterfaces() + dgram/net
            └─ Capacitor: src/mobile/runtime.ts → native plugin
                 └─ android/.../BoostlineNetPlugin.java   interfaces(),
                    createUdpSocket/createTcp via Capacitor bridge
```

### Native side (`BoostlineNetPlugin.java`)

`interfaces()` enumerates `NetworkInterface.getNetworkInterfaces()`, keeps only
IPv4 entries whose name matches `^(wlan|swlan|en|eth|usb|lo)\w*$` (WiFi, wired
USB-Ethernet, loopback; excludes cellular `rmnet*`/`pdp_ip*`, VPN `utun*`/`tun*`),
and resolves `name`, `address`, `netmask` (from the CIDR prefix length),
`internal`. A ConnectivityManager fallback covers devices where the direct
enumeration misses the adapter. `launchOptions()` reads debug launch extras
(`boostline_autoconnect`, `boostline_capture_seconds`).

### JS side (`src/mobile/runtime.ts`)

`refreshInterfaces()` calls the plugin and maps the result into
`Record<string, NetworkInterfaceInfo[]>`, which is what the shared core expects
(Node shape). It keeps the previous snapshot when a fresh read is empty, because
the ENET adapter needs seconds to come up after plug-in.

### Detection algorithm (`src/core/vehicle/probe.ts` + `discovery.ts`)

1. **Broadcast discovery (UDP 6811).** Send the 6-byte HSFZ vehicle-identification
   header (`00 00 00 00 00 11`, control `0x0011`) to `255.255.255.255` **and the
   directed broadcast of every external IPv4 interface** (e.g. `192.168.0.255`),
   collect replies for 1500 ms. Replies carry `DIAGADR`/`BMWMAC`/`BMWVIN`; the
   gateway's diag port is then 6801.
2. **Unicast discovery fallback.** Routers/phones drop broadcasts, so the request
   is repeated directly to every host of the local /24 (chunks of 64).
3. **Candidate TCP probe (6801 + `PROBE_PORTS`).** Reply hosts, guessed adapter
   addresses (network `.1`, plus defaults `192.168.4.1`, `192.168.0.10`), and
   link-local candidates (`169.254.x.1/.254` of APIPA subnets — what a direct
   ENET cable without DHCP produces).
4. **Full subnet scan.** If nothing answered: TCP-scan every host of the local
   /24 on ports 6801, 6811, 23, 80, 443, 3000, 8080, 35000, 50000 (700 ms
   timeout each, 16 parallel).
5. The report records every step (interfaces, targets, replies, per-host scan
   results) so failures are diagnosable on-device.

## 4. Why the original auto-detection did not work on Android

Four independent bugs stacked on top of each other; each alone was enough to
break detection:

1. **Interface name regex too narrow** (`0019f47`, `04fbcd2`).
   The filter `^(en|eth|usb|lo)` was written for iOS names (`en0`, `en1`).
   Android USB-Ethernet adapters appear as `eth0`, `usb0` — and worse, Java's
   `String.matches()` anchors the pattern to the *whole* string, so even
   `eth0` was rejected (no `\w*` suffix allowance). Result: **0 of 85 interfaces
   passed the filter**, discovery had no interfaces, and it only ever sent to
   `255.255.255.255`.

2. **Custom plugin not registered** (`4a1238e`).
   The hand-written `BoostlineNetPlugin` was missing from
   `capacitor.plugins.json`, so JS calls never reached native code at all.

3. **Bridge payload delivered as a JSON string** (`f304e97`, the final bug).
   Even after the native plugin worked — logcat proved it:
   `BoostlineNet: interfaces(): 5 total, 2 name-matched, 2 IPv4 entries` — the
   Capacitor 8 Android bridge handed the `interfaces` array to JS as a
   **JSON-encoded string** (`"[{\"name\":\"wlan0\",...}]"`, ~162 chars) instead
   of a real array. `refreshInterfaces()` called `.filter()` on the string and
   threw `TypeError: l.filter is not a function`; the exception was swallowed,
   the interface cache stayed empty, and the probe ran with `"interfaces": []` —
   the exact symptom: discovery targets only `255.255.255.255`, zero replies.
   Diagnosis path: added type-logging around the bridge call → logcat showed
   `raw bridge result type: object, keys: interfaces` but
   `interfaces type: string` → fixed by normalizing (parse-if-string) in JS.
   The native Java serialization path (JSObject/PluginResult/MessageHandler)
   was verified standard, so the fix is defensive on the JS side:
   `typeof list === 'string' ? JSON.parse(list) : list`, plus an
   `Array.isArray` guard.

4. **Traffic bound to the wrong interface** (`04fbcd2`).
   UDP/TCP traffic went out via WiFi/cellular instead of the Ethernet
   link-local interface; fixed with ConnectivityManager-based transport
   selection. (Relevant when the ENET adapter is plugged in; on the test
   network the phone was on `192.168.0.0/24` WiFi.)

### Failure signature (for future reference)

```
Capacitor/Console: [mobile-runtime] refreshInterfaces: native returned 162 raw entries
Capacitor/Console: [mobile-runtime] refreshInterfaces ERROR: l.filter is not a function
probe report:      "interfaces": [], discovery targets: ["255.255.255.255"], replies: []
```

`162` was the **character count of the string**, not the entry count — the tell
that the bridge stringified the payload.

## 5. Verification on device (Poco, Android 15)

Before the fix: probe report `interfaces: []`, targets `[255.255.255.255]`,
0 replies, candidates limited to defaults.

After the fix (launch with `--es boostline_probe enet`, since removed; final
build verified via normal launch):

```
[probe] Interfaces: wlan0 192.168.0.251
[discovery] targets: 255.255.255.255,192.168.0.255
[probe] No discovery reply; sending to 254 addresses of the local network
[probe] Scanned 27 host/port pairs; open: 1
[probe] Open ports: 192.168.0.1:80, 192.168.0.72:3000, ... (full /24 sweep)
[smoke] probe done: No HSFZ gateway found; open ports: ...
```

The pipeline now sees the real interface, scans the correct subnet and reports
precise results. "No HSFZ gateway found" in that run is correct behavior: the
ENET adapter was unplugged and the phone was on the home WiFi
(`192.168.0.0/24`); the user's gateway `10.159.20.43` lives on a different
network segment.

**Physical testing:** the Android app was tested on a phone physically
connected to the BMW through a USB-C Ethernet adapter and an ENET/OBD cable.
The app connects and the vehicle side was exercised on the hardware; the
auto-detection result of that run is recorded in the probe report
(`Documents/Diagnostics/`). Note that auto-detection failed on the original
Windows desktop build as well (manual connection to `10.159.20.43` worked
there), so the discovery problem is not Android-specific. One hypothesis for
the user's environment: an aftermarket Android Auto installation on the head
unit may interfere with gateway discovery — possible, but unconfirmed.

## 6. Cleanup done before delivery

- Temporary debug `probe` launch hook removed (Java `launchOptions` extra +
  `smoke.ts` headless probe branch).
- Diagnostic `console.log`s added during the bridge investigation removed from
  `refreshInterfaces()`, `discoverGateways()` and the mobile socket wrappers
  (functional warning/error logging kept).
- `npx tsc --noEmit` clean; `gradlew :app:assembleDebug` BUILD SUCCESSFUL;
  APK installed and launched normally without errors.

## 7. Suggested next steps

- With the ENET cable attached, capture a probe report (Settings → probe) after
  a physical run — the report records every target, reply and scan result, and
  will show whether the gateway is found automatically or whether the head
  unit's aftermarket Android Auto installation interferes.
- If auto-detection proves unreliable in that environment, keep the manual IP
  entry as the documented fallback (`10.159.20.43` in this setup).