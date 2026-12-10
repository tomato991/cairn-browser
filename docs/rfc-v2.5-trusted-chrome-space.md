# RFC v2.5: Trusted Chrome Space & Official `DevToolsActivePort` Bridge (Linux)

- **Status**: `VERIFIED`
- **SemVer**: `v2.5.0` (Cairn Package `2.1.0` runtime upgrade)
- **Date**: `2026-12-10`
- **Branch**: `feat/v2.5-trusted-chrome-space`
- **Author**: Cairn Core Architecture (Converged via 2-Round Red-Blue Review with `agy-gemini-bridge` `4 Neon XHigh`)

---

## 1. Background & Verified Root Cause

On Linux, Cairn Browser v2.4 shipped Castlabs Electron `45.5.0+wvcus` (Chromium `156.0.8078.109`) with RFC 8252 `Continue in System Browser` detection (`PR #23`). However, live user testing on `https://gemini.google.com/app` revealed three structural gaps:

1. **Google Server-Side Embedded-Shell Rejection**: Google `accounts.google.com` rejects interactive sign-in inside Electron `WebContentsView` (`accounts.google.com/v3/signin/rejected`, `"This browser or app may not be secure"`), even with `Electron/` stripped from `User-Agent` and `--disable-blink-features=AutomationControlled`.
2. **Hidden Login Pollution in Legacy Chrome Fallback (`launcher.ts`)**:
   - `CHROME_DECLUTTER_PREFS` (`package/cairn/src/linux/launcher.ts:440`) hard-coded `signin: { allowed: false, allowed_on_next_startup: false }`.
   - `chromeSpawnEnv()` (`package/cairn/src/linux/launcher.ts:1176-1179`) injected `GOOGLE_API_KEY="no"`, `GOOGLE_DEFAULT_CLIENT_ID="no"`, `GOOGLE_DEFAULT_CLIENT_SECRET="no"` even for system `/usr/bin/google-chrome`.
   - `chromeArguments()` attached `--remote-debugging-pipe` and `--test-type` at spawn.
3. **UX & Session Discontinuity**:
   - Clicking `Continue in System Browser` left the Google login session inside external Chrome while Cairn's Electron tab remained stuck on `/signin/rejected`.
   - `topbar.ts:422` skipped updating `omniboxInput.value` while focused, leaving `https://gemini.google.com/app` displayed in the URL bar while the page showed `"Couldn't sign you in"`.
   - Corner chip `#auth-handoff-chip` was visually subtle relative to the full-page Google error.

### Comparison with Upstream `citrolabs/ego-lite`

- Upstream `ego-lite` ships only on macOS/Windows (`#761`, `#904` open for Linux) as a full custom-compiled Chromium binary (`156/157`) with native C++ bindings — not Electron — so standard Google sign-in works natively (`#748`).
- Upstream `ego-lite` enforces strict credential isolation: Chrome profile migration is strictly human opt-in (`#619`, `#691`), and `0.6.4.22` blocks `Storage.getCookies` / `Network.getCookies` / `Network.getAllCookies` over Node CDP by default.
- Official Google Chrome binaries **cannot** be legally redistributed inside Cairn's `.deb` package; therefore Cairn `.deb` keeps its lightweight bundle (`~126 MB`, `Suggests: google-chrome-stable | brave-browser | firefox`) and uses **runtime system browser discovery + graceful fallback**.

---

## 2. Red-Blue Converged Architecture

### 2.1 Explicit Non-Goals (Compliance & Security Redlines)

1. **Zero Spoofing / Anti-Detect Evasion**: No forging Google Chrome binary attestation, Client Hints tampering, or BotGuard bypasses inside Electron.
2. **Zero Cross-Engine Cookie Decryption/Injection**: Never decrypt `~/.config/google-chrome/Default/Cookies` (GNOME Keyring `v11`/`v10`) into Electron `WebContentsView` (triggers DBSC / `RotateCookies` session-hijack lockouts).
3. **No `--load-extension` MV3 Sidecar**: Branded system Chrome `>= 137` ignores `--load-extension` (`launcher.ts:1185-1193`), and `chrome.debugger` displays intrusive yellow infobars.
4. **No Bundling Official Chrome Binaries in `.deb`**.

### 2.2 P0: Three-Zero Clean Trusted Chrome Space & Zero-Dead-End UX

1. **Three-Zero Clean Launch Contract (`launcher.ts` & `auth-handoff.ts`)**:
   - **Zero Env Pollution**: Strip `GOOGLE_API_KEY="no"`, `GOOGLE_DEFAULT_CLIENT_ID="no"`, `GOOGLE_DEFAULT_CLIENT_SECRET="no"`, `CHROME_REMOTE_DEBUGGING_PORT`, `ELECTRON_RUN_AS_NODE`.
   - **Zero Sign-In Lockout Prefs**: Dedicated Mode 1 profile `~/.local/share/cairn/trusted-chrome` NEVER writes `signin.allowed: false` or `allowed_on_next_startup: false` (writes only minimal `browser.has_seen_welcome_page: true`).
   - **Zero Automation CLI Flags**: Launch official `/usr/bin/google-chrome` (fallback: Brave -> Edge -> Firefox) with ONLY `--user-data-dir=<trustedProfileDir>` (Mode 1), `--class=CairnTrusted`, and `<safeUrl>` — NEVER `--remote-debugging-pipe`, `--test-type`, `--disable-blink-features=AutomationControlled`, or `--load-extension`. Reuse running instance via `SingletonSocket` (`openChromeAppSocket`) when available.
2. **High-Visibility Trusted Chrome Handoff Bar + Omnibox Fix (`topbar.html`, `topbar.css`, `topbar.ts`, `tab-views.ts`)**:
   - Fix `topbar.ts` stale URL bar on committed navigation into `/signin/rejected` or handoff state (`forceSyncOmnibox`).
   - Display a clear top-of-viewport **Trusted Chrome Handoff Bar** with:
     - Primary CTA: **`Open in Trusted Chrome`** (or clear install guidance if no system browser is installed on host);
     - Persistent opt-in checkbox: **`Always open Google apps in Trusted Chrome`** (`trustedGoogleAutoRoute`, default `false`);
     - Secondary dismiss: **`Stay here`**.
3. **Opt-In Main-Frame Pre-Navigation Router (`tab-views.ts` + `auth-handoff.ts` + `persistence.ts`)**:
   - Strictly scoped to **top-level main-frame navigations** (`will-navigate`) when `trustedGoogleAutoRoute === true`.
   - Explicit exact-host allowlist (`accounts.google.com`, `gemini.google.com`, `aistudio.google.com`, `mail.google.com`, `drive.google.com`, `docs.google.com`, `sheets.google.com`, `slides.google.com`, `calendar.google.com`).
   - NEVER intercepts `www.google.com` search, `fonts.googleapis.com`, `youtube.com` embeds, or subframes/iframes.

### 2.3 P1: `TrustedChromeBridge` (Official `DevToolsActivePort` Bridge + Dual-Lock Firewall)

1. **`package/cairn/src/linux/trusted-bridge.ts`**:
   - Reads `<profileDir>/DevToolsActivePort` (enabled via official Chrome 136+ `chrome://inspect/#remote-debugging` opt-in).
   - Verifies liveness via `<profileDir>/SingletonLock` PID check (`process.kill(pid, 0)`) before connecting, rejecting stale port files cleanly.
   - Connects via native Node.js WebSocket (RFC 6455) as a **single persistent connection** (preventing repeated Chrome authorization prompts) with `1500ms` `Browser.getVersion` handshake.
   - Implements the exact `CdpCall` interface compatible with `LinuxBridge` (`call(method, params, sessionId, timeoutMs)`).
   - Supports **Mode 1 (Default)**: `~/.local/share/cairn/trusted-chrome` AND **Mode 2 (Optional)**: user's existing `~/.config/google-chrome`.
2. **Dual-Lock Security Firewall (Aligned with `ego-lite` `#619` / `#691`)**:
   - **Lock 1 — Target Allowlist (`cairnManagedTargetIds`)**: Only targets created via `Target.createTarget` (or explicitly authorized via `authorizeTarget(id)`) may be attached/commanded; calling `Target.attachToTarget` or `Target.closeTarget` on non-allowlisted personal tabs throws `E_TARGET_OUT_OF_SCOPE`.
   - **Lock 2 — CDP Credential Method Blocklist**: Default hard-blocks `Network.getCookies`, `Network.getAllCookies`, `Storage.getCookies`, `Network.setCookie`, `Network.setCookies`, `Storage.setCookies` throwing `E_CDP_METHOD_BLOCKED` (opt-in override `allowCookieReads: false` by default).
3. **Packaging Hygiene (`skills/cairn-browser/scripts/build-deb.sh`)**:
   - Add `Suggests: google-chrome-stable | brave-browser | firefox` to Debian `control` metadata (zero Chrome binary bundling).

---

## 3. Quantitative Acceptance & Regression Matrix

| Gate | Requirement | Verification Method |
| --- | --- | --- |
| G1: Clean Launch Contract | 0 occurrences of `--remote-debugging-pipe`, `--test-type`, `GOOGLE_API_KEY=no`, `signin.allowed=false` in Trusted Chrome launch args/env/prefs | Unit tests in `launcher.test.mjs` & `auth-handoff.test.mjs` |
| G2: Pre-Router Precision | 100% intercept on allowlisted top-level Google apps when opted-in; 0% false positives on Google Search, fonts, YouTube, subframes, `javascript:`/`file:` | Unit tests in `auth-handoff.test.mjs` |
| G3: Omnibox & Handoff Bar UI | Stale omnibox cleared on `/signin/rejected`; Handoff Bar renders CTA + checkbox + no-browser guidance cleanly | Unit tests in `ui.test.mjs` |
| G4: Dual-Lock Firewall | `E_CDP_METHOD_BLOCKED` on all 6 cookie CDP methods by default; `E_TARGET_OUT_OF_SCOPE` on unowned target attach/close | Unit tests in `trusted-bridge.test.mjs` |
| G5: Live Chrome 158 Handshake | Connect to real host Chrome `158.0.8127.36` `DevToolsActivePort` -> `Browser.getVersion` succeeds, zero yellow banner, cookie read blocked, unowned tab blocked | Live host verification script |
| G6: Full Offline Regression | 100% pass across `cairn-shell`, `ui`, `cairn`, `tsc --noEmit`, `prettier --check`, `unslop_scan.py`, and `.deb` packaging (`Suggests:` present, zero Chrome binary bundled) | Independent `verifier-v25` |

---

## 4. Verification Summary (`2026-12-10`)

- **Core Suite (`package/cairn`, Node `v22.23.5`)**: `npm run build`, `npm run typecheck`, `npm run style:check`, and `npm test` — **1593/1593 passed, 0 failed**.
- **Shell UI & Main Suites (`package/cairn-shell`)**: `src/ui/*.test.mjs` — **14/14 passed**; `src/main/*.test.mjs` — **86/87 passed** (1 pre-existing host-environment failure in `studio-tab.test.mjs:199` when `/opt/cairn/shell/app/studio/3d-studio.html` is already installed on the host, unchanged from `main`).
- **Live Chrome `158.0.8127.36` `DevToolsActivePort` Verification (G5)**:
  - Runtime discovery resolved `/usr/bin/google-chrome-stable` (`kind: "chrome"`) with zero banned flags/env vars.
  - `probeDevToolsActivePort` verified live `DevToolsActivePort` and `SingletonLock` PID liveness.
  - Lock 2 blocked 8/8 cookie and DOMStorage methods with `E_CDP_METHOD_BLOCKED`.
  - Lock 1 blocked unowned `Target.attachToTarget` / `Target.closeTarget` with `E_TARGET_OUT_OF_SCOPE` and `Browser.close` with `E_CDP_METHOD_BLOCKED`.
  - Live WebSocket handshake succeeded against `Chrome/158.0.8127.36` (CDP `1.3`), and filtered `Target.getTargets` returned `[]` (zero personal tabs leaked).
- **Debian Packaging Hygiene (G6)**: Built `.deb` (`126 MiB`) includes `Suggests: google-chrome-stable | brave-browser | firefox`, embeds updated `host.js`/`index.js`/`main.cjs`/`topbar.{html,js}`, and bundles zero official Google Chrome binaries.
- **Layout & Static Hygiene**: `git diff --check main..HEAD` and `unslop_scan.py --range main..HEAD` reported 0 findings; `SHELL_TOPBAR_HEIGHT = 86` (`28px + 28px + 30px`) renders the Trusted Chrome Handoff Bar with zero `WebContentsView` occlusion.
