# PR: Android support through Capacitor 8, native ENET networking and improved gateway discovery

**Title:** Android app: Capacitor 8 support, native ENET networking, improved gateway discovery

## Description

Adds an Android app to Boostline: the same React UI and TypeScript core as the
desktop and iOS apps, wrapped with Capacitor 8, plus native plugins for the
vehicle connection and the BMW DME import. Along the way, gateway auto-detection
was reworked for both platforms — a silent UDP broadcast now falls back to
unicast scans of the local networks and of link-local (APIPA) addresses.

### What's in this PR

**Android app (Capacitor 8)**
- `android/` project: `MainActivity` (BridgeActivity), debug APK, icons/splash.
  `appId: app.boostline.logger`, minSdk 24, target SDK 36.
- Permissions: `INTERNET`, `ACCESS_NETWORK_STATE`, `android.hardware.usb.host`
  (optional), FileProvider for sharing. Nothing else.
- Custom plugins registered in `capacitor.plugins.json` (a registration bug had
  silently dead-ended the JS→native bridge):
  - `BoostlineNetPlugin` (Java): TCP and UDP sockets (data crosses the bridge
    base64-encoded), `interfaces()` enumeration filtered to WiFi / wired-Ethernet
    / loopback names, `launchOptions()` for CI launch hooks.
  - `BoostlineDataPlugin` (Java): downloads `bmw-unified-db` (SHA-256 verified),
    gunzips and opens it read-only in SQLite, answers `query()` calls, progress
    events; system file picker for user-provided `.sqlite` files.
- Mobile TS layer (`src/mobile/`): `Runtime` implementation on top of the native
  plugins (Node-style TCP/UDP sockets, batched `DocumentWriter` for logs in the
  Files app), `createMobileApi()` implementing the same `BoostlineApi` the
  Electron preload exposes, polyfills, startup interface snapshot with retry
  (ENET-over-USB comes up seconds after plug-in).
- Build pipeline: `vite.mobile.config.ts` builds `dist-mobile` from the shared
  UI (`@renderer` alias); web assets are copied into the Android project.

**Native ENET networking**
- USB Ethernet adapters (`eth0`, `usb0`, Android predictable names) are
  enumerated and used as discovery targets.
- A connect that never answers fails instead of hanging (safety-net timeout).

**Improved gateway discovery (shared core, desktop + mobile)**
- `broadcastTargets()` adds the local /24 broadcast for interfaces on larger
  networks (routers/APs drop broadcasts; gateways on other segments are missed).
- `discoverGateways()` gains a unicast subnet fallback when the broadcast gets no
  reply.
- ENET kind: probes link-local (APIPA `169.254.x.x`) addresses before the full
  subnet scan; the "no reply, wrong cable" hard failure is replaced by the probe
  fallback chain.
- `probe.ts` records why every scanned address did not answer and can carry a
  runtime-specific failure note (mobile native connect error).

**Tests**
- New unit tests for the discovery additions (local /24 broadcast, link-local
  candidates, unicast fallback, probe link-local step) and for the TCP fallback
  chain in `EnetAdapter` — all against the existing fake-gateway harness.
- Java regression test for the interface-name regex (`InterfaceNameFilterTest`).

### Why the discovery changes (not just Android)

Auto-detection failed on the original **Windows desktop build** too — connecting
manually to `10.159.20.43` worked, auto-did not. So the discovery gap is not
Android-specific. One hypothesis for that environment (unverified): an aftermarket
Android Auto installation on the head unit may interfere with gateway discovery.
The fallback chain (broadcast → likely addresses → link-local → subnet scan) plus
the detailed probe report should make such setups diagnosable: every target,
reply and scan result is recorded.

### Testing status

Verified:
- `npm run typecheck` (all tsconfigs), `npm test` — 302 tests pass.
- `npm run build` — Electron main/preload/renderer build cleanly.
- `gradlew :app:assembleDebug` + `:app:testDebugUnitTest` — BUILD SUCCESSFUL,
  Java tests pass.
- On-device (Android 15): app launches without errors; interface enumeration
  works (`wlan0`, `lo`); the probe pipeline discovers targets, scans the local
  /24 and writes a report to `Documents/Diagnostics/`.

**Not verified: a physical ENET session against a car.** The ENET adapter/car was
not connected during the final verification run (the gateway `10.159.20.43` sits
on a different network segment). The code paths are covered by unit tests against
the fake gateway, but end-to-end hardware validation is still open.

### Known limitations

- iOS has no native plugins yet (the mobile TS layer falls back to rejections);
  an iOS release with car connectivity needs the two plugins ported to Swift.
- USB Ethernet path implemented but untested on real hardware (see above).
- Debug-signed APK; release signing/versioning not configured.
- Web assets are synced by copying `dist-mobile` into the Android project;
  `npx cap sync android` would be more robust.

### Docs

- `docs/android-implementation.md` — full implementation report (build pipeline,
  plugins, JS layer, bug history, iOS parity, limitations).
- `docs/android-enet-autodetection.md` — the auto-detection failure analysis and
  fix (bridge stringification, regex anchoring, transport binding).
- `CHANGELOG.md` — Android entry under Unreleased.

### Notes for reviewers

- The commit history preserves the original development commits (including the
  intermediate debug-logging commits); the final cleanup commit removes the
  troubleshooting traces and keeps the functional logging and tests.
- Core changes are platform-neutral and covered by the existing desktop test
  suite; the Electron app is unaffected apart from the improved discovery.