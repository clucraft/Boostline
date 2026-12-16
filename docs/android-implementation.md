# Boostline Android Implementation Report

Date: 2026-12-15 · App: **Boostline** (`app.boostline.logger`, versionName 1.0, versionCode 1)
Status: working on device (Poco, Android 15) · APK: `/srv/openhands-workspace/boostline/app-debug.apk`
Companion report: [android-enet-autodetection.md](android-enet-autodetection.md) (gateway auto-detection detail)

## 1. Overview

Boostline is a BMW diagnostic/logging app originally built as an Electron desktop
application (TypeScript/React). The Android app is a **Capacitor 8 wrapper around the
same React UI and the same TypeScript core** — only the platform boundary (networking,
file system, native data import) is reimplemented for mobile. The Android implementation
was added in commit `d7cd5dc` ("Add Android support for wired ENET") and hardened across
~8 subsequent commits.

Key design rule: **the core logic is shared, never forked.** `src/core/**` (HSFZ protocol,
discovery, probe, session, BMW DME import) is platform-neutral; it talks to a `Runtime`
abstraction. Desktop implements `Runtime` with Node primitives; mobile implements it with
Capacitor plugins. `src/renderer/**` (the React UI) is reused verbatim via the `@renderer`
alias, plus a mobile stylesheet override.

## 2. Build & delivery pipeline

```
npm run mobile:build            vite build --config vite.mobile.config.ts
   └─ root: src/mobile, outDir: dist-mobile, target: safari15
      aliases: @shared→src/shared, @core→src/core, @renderer→src/renderer/src
      events/buffer aliased to browser npm builds (Node built-ins replaced)
cd android && ./gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

- `capacitor.config.ts`: `appId: app.boostline.logger`, `appName: Boostline`, `webDir: dist-mobile`.
  (The repo currently syncs the web assets by copying `dist-mobile` into
  `android/app/src/main/assets/public` rather than `npx cap sync`.)
- `src/mobile/entry.ts` import order: `polyfills` → `install` → `../renderer/src/main` →
  `mobile.css` (mobile styles load last and override desktop styles).
- Gradle: minSdk 24, compile/target SDK 36 (`android/variables.gradle`), debug APK
  unsigned-for-release (debug keystore). `MainActivity` is a plain `BridgeActivity`.

### Manifest / permissions

| Permission / feature | Purpose |
| --- | --- |
| `INTERNET` | HSFZ TCP/UDP to the gateway |
| `ACCESS_NETWORK_STATE` | ConnectivityManager interface detection |
| `android.hardware.usb.host` (required=false) | USB-C Ethernet (ENET) adapter support |
| `USB_PERMISSION` | declared for USB host mode |
| FileProvider (`${applicationId}.fileprovider`) | Capacitor file sharing |

## 3. Source layout

```
android/app/src/main/java/app/boostline/logger/
├── MainActivity.java                     BridgeActivity, singleTask launcher
└── plugins/
    ├── BoostlineNetPlugin.java   (475 L) TCP/UDP sockets + interface enumeration
    └── BoostlineDataPlugin.java  (355 L) BMW DME SQLite download/import/query

src/mobile/
├── entry.ts        bundle entry (polyfills → install → shared UI → mobile.css)
├── polyfills.ts    Buffer global, Object.hasOwn, Array.at, structuredClone fallback
├── install.ts      setRuntime(mobileRuntime), createMobileApi(), window.boostline,
│                   interface snapshot with retry (ENET adapter comes up late), runLaunchTest
├── plugins.ts      registerPlugin('BoostlineNet'|'BoostlineData') + TS interfaces + web stubs
├── runtime.ts      Runtime impl: NativeTcpSocket, NativeUdpSocket, DocumentWriter,
│                   refreshInterfaces(), netStats, lastConnectFailure()
├── api.ts          createMobileApi(): the BoostlineApi the desktop preload exposes
├── storage.ts      settings/presets/BMW-data JSON in Library/, runs/logs in Documents/
└── smoke.ts        CI launch-test hook (autoconnect/capture/import via launch extras)
```

## 4. Native plugins (Java, Capacitor)

Both custom plugins are registered in
`android/app/src/main/assets/capacitor.plugins.json` — this registration was itself a bug
fix (`4a1238e`): without it, JS `registerPlugin` calls silently never reached native code.

### 4.1 `BoostlineNetPlugin` — vehicle networking

Socket data crosses the JS↔Java bridge **base64-encoded** (`android.util.Base64`,
NO_WRAP). All connection state lives in `ConcurrentHashMap`s touched only from an
executor/cached-thread-pool; receivers run on dedicated threads.

| Method | Behavior |
| --- | --- |
| `tcpConnect {host, port, timeoutMs}` | Opens a `Socket` on a background thread, returns `{id}` (UUID); rejects on failure |
| `tcpWrite {id, data}` | Writes base64-decoded bytes |
| `tcpClose {id}` | Closes and removes |
| `udpBind {port?}` | Binds a `DatagramSocket` (port 0 = ephemeral), returns `{id}` |
| `udpSend {id, data, host, port}` | Sends base64-decoded datagram; broadcast supported |
| `udpClose {id}` | Closes socket |
| `interfaces()` | Enumerates `NetworkInterface.getNetworkInterfaces()`, filters names with `^(wlan|swlan|en|eth|usb|lo)\w*` (WiFi, USB-Ethernet, loopback; excludes cellular `rmnet*`/`pdp_ip*`/`ccmni*` and VPN `utun*`/`tun*`/`tap*`), emits IPv4 entries `{name, address, netmask, internal}`; netmask derived from the CIDR prefix length. ConnectivityManager fallback when direct enumeration misses an adapter |
| `launchOptions()` | Reads debug launch extras `boostline_autoconnect`, `boostline_capture_seconds` (used by `smoke.ts` CI hook) |
| `log {message}` | Mirrors a message into logcat (`BoostlineNet` tag) |

Events pushed to JS via `notifyListeners`: `tcpData {id, data}`, `tcpClose {id, error?, code?}`,
`udpData {id, data, address, port}`.

**Bridge quirk (fixed in `f304e97`):** the `interfaces` array arrives in JS as a JSON-encoded
*string* rather than a real array. `refreshInterfaces()` normalizes it (`JSON.parse` when
`typeof === 'string'`, `Array.isArray` guard). See the autodetection report for the full
diagnosis.

### 4.2 `BoostlineDataPlugin` — BMW DME database import

Runs the `gediz/bmw-unified-db` import natively instead of via Node:

| Method | Behavior |
| --- | --- |
| `openDownloaded {url, sha256?}` | Downloads `bmw.sqlite.gz` over `HttpURLConnection` with progress events (`download` phase, ~1 MB steps), verifies SHA-256 when provided, gunzips to a temp file, opens read-only SQLite |
| `openPicked()` | System document picker (ActivityResult contract, `REQUEST_CODE_PICK_FILE`); opens a user-picked `.sqlite`/`.sqlite.gz` |
| `query {sql, params?}` | `rawQuery` on the open DB, returns `{columns, rows}` as arrays (JS maps to objects in `api.ts`) |
| `close()` | Closes DB, deletes temp files |
| `progress` event | `{phase: download\|verify\|unpack, received?, total?}` |

Single-thread executor serializes DB access; temp files tracked for cleanup; gzip
detected by magic bytes.

### 4.3 Third-party plugins in use

`@capacitor/filesystem` (runs/logs/reports in Documents, app-private JSON in Library),
`@capacitor/share`, `@capacitor-community/keep-awake` (screen stays on while connected —
mobile OSes suspend backgrounded apps).

## 5. JS-side mobile layer (`src/mobile/`)

### 5.1 `runtime.ts` — the `Runtime` implementation

- **`NativeTcpSocket` / `NativeUdpSocket`**: implement the core's `TcpSocket`/`UdpSocket`
  interfaces on top of the native plugin; subscribe to `tcpData`/`udpData` events, decode
  base64 → `Buffer`, expose Node-style `on('data'/'close'/'error')` semantics.
- **`createUdpSocket()`**: Android gets full UDP incl. broadcast; on iOS it throws
  (Apple blocks UDP broadcast without an entitlement) so the core falls back to TCP
  probing of candidate hosts.
- **`DocumentWriter`**: batched `Filesystem.appendFile` (flush at 64 KB or 250 ms) so log
  writing doesn't hammer the bridge; runs/logs land in the app's Documents folder and show
  up in the system Files app.
- **`refreshInterfaces()`**: calls the plugin, normalizes the stringified payload, filters
  to `^(wlan|swlan|en|eth|usb|lo)\w*`, keeps the previous snapshot when a fresh read is
  empty (ENET-over-USB takes seconds to come up after plug-in).
- **`netStats`** + **`lastConnectFailure()`**: connection counters and a short-lived
  failure memo surfaced in the UI.
- `supportsUdp()` gates UDP features per platform.

### 5.2 `install.ts` — startup

```
setRuntime(mobileRuntime)
window.boostline = createMobileApi()      // same shape as the Electron preload API
interfacesReady()                          // snapshot + retry (6×2 s) while empty
runLaunchTest(api)                         // CI hook, no-op in normal use
```

The retry loop exists because Android brings the ENET-over-USB interface up *after* app
start/plug-in; discovery must have targets before the first connect.

### 5.3 `api.ts` — `createMobileApi()`

Implements the full `BoostlineApi` contract (`src/shared/ipc.ts`) in-app:
session wiring (`@core/session` with `enetOptions: { scanSubnet: true, identTimeoutMs: 4000 }`),
adapter list (Simulator, MHD WiFi, bootmod3 WiFi, ENET cable), BMW DME download via
CapacitorHttp against the GitHub releases API (with redirect fallback for rate limits),
settings/presets/run persistence through `storage.ts`, `KeepAwake` toggling on
connect/live status, probe runs via the shared `runProbe()`.

### 5.4 `storage.ts`

App-private JSON (`settings.json`, presets, imported DME metadata) in `Library/`;
user-visible logs/runs in `Documents/`. Mobile default: one Y-axis per graph (phone
screen has no room for five), fixed data-dir label.

### 5.5 `polyfills.ts`

`Buffer` global (the core uses Node `Buffer`), `Object.hasOwn`/`Array.at` for Safari 15,
`structuredClone` JSON fallback. Vite aliases swap Node built-ins `events`/`buffer` for
their browser npm builds.

## 6. Shared core (unchanged, platform-neutral)

- `src/core/vehicle/hsfz.ts` — HSFZ framing/control codes (ident 6811, diag 6801)
- `src/core/vehicle/discovery.ts` — broadcast/unicast gateway discovery, candidate hosts,
  link-local (APIPA) candidates, subnet scan helpers
- `src/core/vehicle/probe.ts` — the 5-step auto-detection pipeline
- `src/core/session.ts` — connect/capture/live session state machine
- `src/core/bmwdata/*` — DME pack import + SQL readers (mobile uses the native SQLite
  plugin as its `SqlReader`)

## 7. Android-specific bug history (what it took to get here)

| Commit | Fix |
| --- | --- |
| `d7cd5dc` | Initial Android wired-ENET support |
| `4a863c2` | `BoostlineDataPlugin` for native BMW DME import |
| `0019f47` | Interface regex: `^(en|eth|usb|lo)` missed Android's `eth0`/`usb0` (written for iOS `en0`/`en1`) → discovery ran with zero interfaces |
| `c30b6b8` | Debug logging to trace an Android connection hang |
| `1994294` | In-app diagnostic log viewer (later **removed** — the Logs tab was a troubleshooting aid, not a feature) |
| `7f63813` | Startup error spam from `Filesystem.mkdir` |
| `4a1238e` | **Custom plugins never registered** in `capacitor.plugins.json` → JS calls silently dead |
| `04fbcd2` | Java `String.matches()` full-anchoring rejected every interface name (needed `\w*`); UDP/TCP bound to WiFi/cellular instead of the Ethernet link-local interface; error logging |
| `f304e97` | **Bridge delivered the `interfaces` array as a JSON string** → `refreshInterfaces()` threw on `.filter()`, auto-detection ran with empty interfaces → normalize in JS |

Net effect: four independent layers each had a bug (native enumeration, plugin
registration, bridge serialization, socket transport selection); the failure signature
was always the same — discovery with `"interfaces": []` and only `255.255.255.255` as a
target. Full detail in the autodetection report.

## 8. iOS parity status

| Component | iOS state |
| --- | --- |
| `BoostlineNetPlugin.swift` | **Absent** — `ios/App/App/` has only AppDelegate/SceneDelegate |
| `BoostlineDataPlugin.swift` | **Absent** |
| UDP broadcast | Blocked by Apple without entitlement; `createUdpSocket()` throws and the core falls back to TCP candidate probing |
| `cap sync ios` | Configured (`npm run mobile:sync`) but no native plugins to sync |

iOS currently relies on the web fallbacks registered in `plugins.ts` (all `unavailable()`
rejections / empty results). Any iOS release needs the two native plugins ported.

## 9. Testing & verification

- **Static:** `npm run typecheck` (three tsconfigs incl. `tsconfig.mobile.json`) — clean.
- **Build:** `./gradlew :app:assembleDebug` — BUILD SUCCESSFUL.
- **On-device (Poco, Android 15, WebView 158):**
  - Normal launch: interfaces detected (`wlan0 192.168.0.251/24`, `lo`), no console errors.
  - ENET probe: interface enumeration, broadcast + unicast discovery, full /24 TCP scan
    with per-host results, report written to `Documents/Diagnostics/probe_enet_*.json|.txt`.
  - **Physical vehicle testing:** the app was run on a phone physically connected to the
    BMW through a USB-C Ethernet adapter and an ENET/OBD cable; the app connects and the
    vehicle side was exercised on hardware. Auto-detection on that setup is not confirmed
    end-to-end — see the caveat in §10.5.
  - Unit tests: `test/enet.test.ts`, `test/hsfz.test.ts`, and the Java
    `InterfaceNameFilterTest` cover the regex/filter behavior.
- Debug hooks used during development (headless probe via `--es boostline_probe`) were
  **removed** before delivery; the `boostline_autoconnect` CI hook remains by design.

## 10. Known limitations & next steps

1. **iOS has no native plugins** — port `BoostlineNetPlugin`/`BoostlineDataPlugin` to Swift
   before any iOS release that needs car connectivity (see §8).
2. **`main` is not pushed** — 10 local commits ahead of `origin/main`.
3. **APK is debug-signed** — a release build needs a signing config + version bump
   (currently versionCode 1 / 1.0).
4. **Asset sync is manual** (`cp dist-mobile → android/app/src/main/assets/public`);
   consider `npx cap sync android` in the build script to avoid drift.
5. **ENET auto-detection not confirmed end-to-end on the vehicle** — the physical setup
   (phone + USB-C Ethernet adapter + ENET/OBD cable to the BMW) was used for testing and the
   app connects, but automatic gateway detection on that configuration is not confirmed.
   Auto-detection also failed on the original Windows desktop build (manual connection to
   `10.159.20.43` worked there), so this is not an Android-only problem; an aftermarket
   Android Auto installation on the user's head unit is a possible but unconfirmed
   interference factor. A probe report captured with the cable attached will show exactly
   which discovery step fails.
6. **Bridge stringification is defended, not root-caused in Java** — the JS-side
   normalization is robust, but if other plugins ever return nested structures, the same
   pattern (or a Capacitor upgrade check) applies.