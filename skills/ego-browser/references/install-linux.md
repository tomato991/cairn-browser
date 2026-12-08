# Cairn on Linux

From a clone of this repository, with Node.js 22+ and Chrome or Chromium installed:

```sh
sh skills/ego-browser/scripts/install-linux.sh
cairn skill
cairn status
cairn nodejs <<'EOF_JS'
const task = await taskSpace('linux-demo');
const page = task.page('p1');
await page.goto('https://example.com');
console.log(await page.snapshot());
EOF_JS
```

The installer requires Node.js 22+ (from `PATH`, `~/.local/node22/bin/node`, or
`CAIRN_NODE_BIN`/`EGO_NODE_BIN`) and a Chrome/Chromium binary (`google-chrome`,
`chromium`, or `CAIRN_CHROME_BIN`/`EGO_CHROME_BIN`). It builds this checkout
when `dist/out/index.js` is missing and writes `~/.local/bin/cairn`, a wrapper
that pins the Node.js path and supports `-e CODE`, `nodejs`, `skill`, `status`,
and `stop`. Pass `--with-ego-alias` to also write `~/.local/bin/ego-browser` as
a shim that forwards to `cairn` (not a symlink); the default install leaves it
alone. No system security policy is changed. Linux activation happens after
`.env` loading and browser discovery; `CAIRN_LINUX=1` enables it explicitly
(including CI), and `CAIRN_LINUX=0` disables it. Existing native `ego` bindings
are preserved.

`CAIRN_*` is the primary environment prefix. Every `CAIRN_X` is mapped to
`EGO_X` before configuration is read, and `CAIRN_X` wins when both are set.
`EGO_*`-only settings still work but print a one-time deprecation warning:

```sh
CAIRN_CHROME_BIN=/usr/bin/google-chrome cairn doctor
CAIRN_BROWSER_SECURITY=default cairn status
CAIRN_LINUX_HEADLESS=1 cairn status
```

The managed host owns Chrome through `--remote-debugging-pipe`; it never probes
port 9222 or attaches to an external browser. `EGO_LINUX_PORT` is rejected.
The Chrome sandbox stays enabled, including in CI. A system that cannot run
sandboxed Chrome must resolve that configuration itself; the host does not
silently disable the sandbox.

Configuration (process environment or the agent workspace's `.env`):

| Variable                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EGO_CHROME_BIN`              | Executable path or command on PATH; otherwise Chrome/Chromium is discovered.                                                                                                                                                                                                                                                                                                                                                                          |
| `EGO_CHROME_MIN_VERSION`      | Lowest supported Chrome major for `cairn doctor` and host startup warnings; default `140`.                                                                                                                                                                                                                                                                                                                                                            |
| `EGO_CHROME_MAX_VERSION`      | Highest supported Chrome major; default `170`.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `EGO_CHROME_STRICT_VERSION`   | `1` makes an out-of-range Chrome version abort host startup; by default it only adds an audit warning.                                                                                                                                                                                                                                                                                                                                                |
| `EGO_LINUX_HEADLESS`          | `1` forces headless; `0` requires `DISPLAY` or `WAYLAND_DISPLAY`. Otherwise a display selects headed mode.                                                                                                                                                                                                                                                                                                                                            |
| `EGO_LINUX_STATE_DIR`         | Private host directory; default is `$XDG_CACHE_HOME/ego-lite/linux` or `~/.cache/ego-lite/linux`. Use a short path for Unix sockets.                                                                                                                                                                                                                                                                                                                  |
| `EGO_BROWSER_STATE_DIR`       | Optional page-label/ref ledger location; defaults to the Linux host's private directory.                                                                                                                                                                                                                                                                                                                                                              |
| `EGO_CHROME_PROXY`            | `off` sends `--no-proxy-server`; `system` passes no proxy flags and keeps the platform settings; `pac+URL` uses `--proxy-pac-url=URL`; `auto` (or unset) probes the local candidates; any other value is used as `--proxy-server`. Proxy variables win over detection: `https_proxy`/`HTTPS_PROXY`, then `http_proxy`/`HTTP_PROXY`, then `all_proxy`/`ALL_PROXY`. `socks5h://` is rewritten to `socks5://` because Chrome does not accept the former. |
| `EGO_CHROME_PROXY_CANDIDATES` | Comma-separated `host:port` list tried in order by automatic detection; default `127.0.0.1:7890,127.0.0.1:7899,192.168.0.245:7890`.                                                                                                                                                                                                                                                                                                                   |
| `EGO_CHROME_PROXY_BYPASS`     | Extra comma-separated proxy bypass entries, appended to the defaults (`<-loopback>;localhost;127.0.0.1;::1;192.168.0.0/16;10.0.0.0/8;172.16.0.0/12;*.local`).                                                                                                                                                                                                                                                                                         |
| `EGO_CHROME_EPHEMERAL`        | `1` gives each host a temporary profile that is deleted on stop; the default keeps `<state dir>/profile-headed` or `profile-headless`.                                                                                                                                                                                                                                                                                                                |
| `EGO_AX_PREWARM`              | `0` disables the host's background accessibility session for new pages; prewarming is on by default and reused by snapshots.                                                                                                                                                                                                                                                                                                                          |
| `EGO_STORAGE_STATE`           | `0` disables `page.exportStorageState()`, `page.importStorageState()`, `taskSpace(..., { persistAuth })`, and their host RPCs.                                                                                                                                                                                                                                                                                                                             |
| `EGO_BROWSER_OVERLAY`         | `0` disables `page.overlay()` / `page.clearOverlay()`; calls return `EGO_UNSUPPORTED`.                                                                                                                                                                                                                                                                                                                                                                |
| `EGO_BROWSER_OVERLAY_TEXT`    | Default status text for `page.overlay()` without `text`; defaults to `Agent is working…`.                                                                                                                                                                                                                                                                                                                                                             |

By default the host probes the local proxy candidates over TCP (200 ms each)
and gives Chrome the first reachable one as `--proxy-server`, so a stale system
PAC cannot point Chrome at a dead port. `EGO_CHROME_PROXY=system` restores the
platform PAC behavior, `off` forces a direct connection, and an explicit URL
skips detection.

A host is shared by CLI rounds using the same Chrome binary, headed/headless
mode and explicit `EGO_CHROME_PROXY` value; the resolved display is not part of
that identity, so headed and headless hosts live in separate directories and
`cairn stop` stops both. Profiles persist across host restarts unless
`EGO_CHROME_EPHEMERAL=1`; a `SingletonLock` left by a dead Chrome is cleared
before launch. Task
spaces use separate off-the-record BrowserContexts, including separate cookies
and local storage. Only the synthetic `Default` profile is offered; personal
Chrome profiles and their logins are not imported. Unknown profile ids fail.
Task ids, tabs, ownership, page labels and refs survive CLI exit while that host
is alive. Host restart, browser crash, build/configuration changes, or 30 minutes
without connected clients ends that session; off-the-record browser data is not
saved across host restarts unless `taskSpace(name, { persistAuth })` is used
(which stores AES-256-GCM encrypted cookies and origin storage per auth slot
under `<state dir>/spaces/<safe>.state.enc` with mode `0600` across handoff
return, `task.finish()`, `task.close()`, and host restarts). Old task ids are
not reused.

On a desktop, `task.handOff({ reason?, actionLabel?, timeoutMs? })` activates
the owned window, mounts an isolated-world top handoff bar (surviving strict
CSP and cross-origin redirects), and blocks subsequent agent API/CDP operations,
including existing sessions, until the user clicks the bar button or explicit
takeover. Call `await task.waitForControl({ timeoutMs? })` to wait for
`{ resumed, resolution, url, elapsedMs }` (`"user_handed_back"`,
`"user_cancelled"`, or `"timeout"`; clicking cancel transitions ownership to
`"user"` without saving `persistAuth`). `task.finish()` leaves the task
user-owned; `task.close()` disposes its context. Headless handoff and finish
that retains tabs fail explicitly because there is no user window;
`task.finish({ keep: [] })` can close an entirely agent-owned task. Use
`takeOverTaskSpace(task.id)` only when the user has authorized taking back
control. The Linux host has no native Ego Lite Spaces permission-prompt
integration. In the non-legacy snapshot modes it covers the main document AX
tree plus same-process and out-of-process iframe (OOPIF) subtrees, which are
nested under their `Iframe` owners and recurse through nested frames. Set
`EGO_SAME_PROCESS_IFRAME=0` or `EGO_OOPIF_SNAPSHOT=0` to disable either kind.
Browser-wide CDP capabilities are deliberately restricted to protect other
task contexts.
In the non-legacy snapshot modes (`full`, `interactive`, `text`), text-only
table rows, list items and definition lists are compressed into one semantic
line each; rows that contain actionable refs keep their structure. Set
`EGO_SNAPSHOT_SEMANTIC=0` to disable the compression.

Open a URL in a desktop browser window that outlives the CLI round (this is also
what the **Cairn** desktop entry runs):

```sh
cairn open https://example.com
```

The menu entry installs to `~/.local/share/applications/cairn.desktop` (or
`/usr/share/applications/cairn.desktop` from the `.deb` package) with the icon
under `hicolor/scalable/apps/`; the installer refreshes the desktop and icon
caches when the tools are available.

When Cairn Native Shell is present (bundled at `/opt/cairn/shell/` by the `.deb`
package, or in `~/.cache/cairn/electron-shell/`), headed `cairn open` defaults
to Cairn Native Shell (`Castlabs Electron + BaseWindow + WebContentsView`),
which provides a custom frameless top bar, a `⋮` menu, and an instant 6-theme
switcher (`dark`, `light`, `aurora`, `amber`, `crimson`, `paper`). Headless
automation defaults to Chrome/Chromium.

To switch engines or roll back in one command:

```sh
cairn open --engine=chrome https://example.com
CAIRN_SHELL=chrome cairn open https://example.com
```

The `.deb` desktop entry also provides **New Cairn Window** (`cairn open --new-window %u`)
and **Open in System Chrome** (`cairn open --engine=chrome %u`) right-click
actions. Set `CAIRN_SHELL=native` (or `--engine=native`) to require Cairn
Native Shell explicitly, or set `CAIRN_SHELL_BIN` / `CAIRN_SHELL_APP` to override
the runtime binary or shell app directory (setting either to empty disables
native shell discovery). With `--engine=chrome`, `cairn open` launches a Chrome
window with `--no-startup-window` (full browser window by default, or pass
`--app` / `CAIRN_OPEN_MODE=app` for the minimal App Shell).

Stop the host and discard its contexts with:

```sh
cairn stop
```

Every command above also accepts the compatible `ego-browser` alias.

## Debian package (`.deb`), Cairn Native Shell, and bundled Chromium

`sh skills/ego-browser/scripts/build-deb.sh` builds a self-contained `.deb`
that bundles Node.js 22 (`/opt/cairn/node`) and Cairn Native Shell under
`/opt/cairn/shell/` (Castlabs Electron runtime at `/opt/cairn/shell/electron`
plus the `package/cairn-shell` app at `/opt/cairn/shell/app/`), so headed
desktop windows require neither system Node.js nor a host browser.

- `CAIRN_BUNDLE_SHELL=1|0`: default `1` (builds `package/cairn-shell` and
  bundles Castlabs Electron under `/opt/cairn/shell/`; `0` skips Cairn Native
  Shell and restores `CAIRN_BUNDLE_CHROME=1` as the default).
- `CAIRN_SHELL_ELECTRON_DIR=<dir>`: Castlabs Electron runtime directory to stage
  (default `~/.cache/cairn/electron-shell/v45.5.0+wvcus`).
- `CAIRN_BUNDLE_SHELL_STRIP=1|0`: default `1` (runs `strip --strip-unneeded` on
  the staged `/opt/cairn/shell/electron` binary without touching the cache).
- `CAIRN_BUNDLE_SHELL_TRIM_LOCALES=1|0`: default `1` (keeps `en-US`, `en-GB`,
  `zh-CN`, `zh-TW`, `ja`, and `ko` locale packs).
- `CAIRN_BUNDLE_CHROME=1|0|<dir>`: defaults to `0` when `CAIRN_BUNDLE_SHELL=1`
  so the `.deb` stays compact, or `1` when `CAIRN_BUNDLE_SHELL=0`. Set
  `CAIRN_BUNDLE_CHROME=1` explicitly to opt into bundling pinned open-source
  Chromium `141.0.7390.37` (`r1194`, BSD-3-Clause, SHA-256
  `5ad70cf662e7090354edbe84e1a01ac531fd217f37f5001f0d2efbe0d152b396`) at
  `/opt/cairn/chrome/chrome` alongside or instead of Cairn Native Shell, or
  `<dir>` to bundle a local browser directory containing executable `chrome`.
- `CAIRN_BUNDLE_CHROME_TRIM_LOCALES=1|0`: default `1` (keeps `en-US`, `en-GB`,
  `zh-CN`, `zh-TW`, `ja`, and `ko` locale packs).
- `CAIRN_BUNDLE_CHROME_STRIP=1|0`: default `1` (strips unneeded symbols from the
  staged `/opt/cairn/chrome/chrome` binary to cut ~190 MB uncompressed without
  touching the download cache).
- `CAIRN_FORCE_BUNDLED_CHROME=1` (or `EGO_FORCE_BUNDLED_CHROME=1`): forces the
  bundled `/opt/cairn/chrome/chrome` ahead of system Chrome/Chromium.
- `CAIRN_USE_BUNDLED_CHROME=0`: skips `/opt/cairn/chrome/chrome` at runtime and
  uses host browser discovery instead.
- `CAIRN_PREFER_CFT=1`: prefers a Chrome for Testing installation over the
  bundled or system browser when present.
- `CAIRN_CHROME_BIN=<path>`: explicitly overrides the browser executable path.

### Hybrid Chrome discovery, themes, and infobars

At runtime, Cairn resolves the browser executable in this priority order:

1. Explicit `CAIRN_CHROME_BIN` / `EGO_CHROME_BIN`.
2. Bundled `/opt/cairn/chrome/chrome` when `CAIRN_FORCE_BUNDLED_CHROME=1` (or
   `EGO_FORCE_BUNDLED_CHROME=1`).
3. Chrome for Testing when `CAIRN_PREFER_CFT=1`.
4. System `PATH` Chrome/Chromium (`google-chrome`, `google-chrome-stable`,
   `chromium`, `chromium-browser`, `/snap/bin/chromium`) when its major version
   is `>=` the bundled Chromium's major version (gains latest security updates,
   H.264/AAC, and Widevine DRM inside an isolated Cairn profile without touching
   personal Chrome data).
5. Bundled open-source Chromium `/opt/cairn/chrome/chrome` (automatic
   zero-dependency fallback on bare/offline Linux hosts or when system Chrome is
   older than bundled; disable with `CAIRN_USE_BUNDLED_CHROME=0`).
6. Cached Chrome for Testing as a last-resort fallback.

- **Themes & HandOff**: Official Google Chrome 137+ loads Cairn themes
  automatically over CDP (`Extensions.loadUnpacked`), while the HandOff overlay
  uses a CDP isolated world (no `--load-extension` needed).
- **Zero-infobar declutter**: Default declutter suppresses browser infobars
  cleanly by adding `--test-type` alongside
  `--disable-blink-features=AutomationControlled` (without weakening TLS
  validation) and defaulting `GOOGLE_API_KEY=no`, `GOOGLE_DEFAULT_CLIENT_ID=no`,
  and `GOOGLE_DEFAULT_CLIENT_SECRET=no` for unbranded Chromium.
- **Per-channel profile isolation**: Default profiles are isolated per browser
  channel (`profile-headed-system`, `profile-headed-bundled`,
  `profile-headed-cft`, and `profile-headless-*`) with automatic non-destructive
  backup (`.bak-<ts>`) on major-version downgrade.

## Security policy

The default tier is `balanced` (`EGO_BROWSER_SECURITY=strict|balanced|open`).
Uploads are checked against realpath roots, a secret-path blacklist, `..`
traversal and size limits; downloads deny executable extensions and enforce a
size cap, landing in `downloads/tasks/<space>/` at 0600. Audit is a 0600 JSONL
log under `<state>/audit` with rotation and, in strict mode, a hash chain.
Task-level CDP calls for cookies, `Fetch.*`, certificate overrides, download
behavior and file-chooser interception are denied; `Runtime.evaluate` and
`Runtime.callFunctionOn` are audited by hash. `strict` uses an allowlist and
ignores every `EGO_BROWSER_POLICY_*` / `EGO_BROWSER_ALLOW_*` flag (so eval can
not be opted in through the environment), while unknown tier values fail closed
to `strict`. In `balanced`, a feature can be rolled back with
`EGO_BROWSER_POLICY_{DOWNLOAD,UPLOAD,DIALOG,PERM,EVAL,AUDIT}=0`; `open` restores
the old behavior.

Permissions are set with `Browser.setPermission` for the page's origin (and
the task's browser context) when it navigates. Chrome 158 accepts
`geolocation`, `notifications`, `camera`, `microphone` and `midi`;
`audioCapture`/`videoCapture` map to `microphone`/`camera`, and
`clipboardReadWrite`, `idleDetection` and `sensors` are rejected by this Chrome
build (no CDP name). `--deny-permission-prompts` was measured and does not
change `navigator.permissions.query()`, so the CDP path is the enforced one.
With the policy on, `navigator.permissions.query({name:"geolocation"}).state`
returns `denied`.

## Fingerprint notes

The launcher adds three Chrome-native flags by default; `EGO_CHROME_ANTI_DETECT=0`
removes all three:

- `--disable-blink-features=AutomationControlled` keeps `navigator.webdriver`
  false even when automation enables it.
- `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` stops WebRTC from
  sending UDP outside the proxy and leaking the host address.
- `--window-size=1920,1080` gives the headless window a desktop size instead of
  the 800x600 default.

Headless mode adds `--ozone-override-screen-size=1920,1080` (inside the same
anti-detection switch) so `screen` matches the 1920x1080 window, and
`--enable-gpu` so WebGL uses the host GPU instead of SwiftShader. Set
`EGO_CHROME_DISABLE_GPU=1` to opt out; Chrome then runs with `--disable-gpu`
and falls back to SwiftShader. Both are native Chrome flags, not faked values.

Headless pages receive `Emulation.setUserAgentOverride` before their first
navigation: the UA is rewritten from `HeadlessChrome/158...` to
`Chrome/158...`, `navigator.platform` becomes `Linux x86_64`, and Client Hints
report Chromium/Google Chrome with the real version. `EGO_BROWSER_UA_OVERRIDE=0`
keeps the native UA. Headed pages are never overridden. `EGO_BROWSER_LOCALE`
sets both `--lang` and the locale override; `EGO_BROWSER_TIMEZONE` sets the
timezone override. Both are off unless configured, because guessing them from
the exit IP would be its own fingerprint.

Input timing is unchanged by default. `EGO_BROWSER_HUMAN_MOUSE=1` opts into a
short Bezier move with 8-20 ms sampling and a 30-120 ms press hold; it is
deliberately not a click-track model.

CDP audit: the runtime does not send a global `Runtime.enable`; dedicated
`Runtime.enable` + `Runtime.addBinding` sessions attach strictly on page targets
of spaces in `agentDelegatedToUser` during handoff and disable/detach on exit
(`cairn open` and agent-owned tabs never enable `Runtime`). `Target.setAutoAttach`
keeps `waitForDebuggerOnStart: true` because that is how out-of-process iframes
are attached and resumed before their first script runs;
`Runtime.evaluate` sends plain expressions with no `sourceURL`, so there is no
identifier to neutralize. Do not add JavaScript overrides for `navigator`,
WebGL or screen properties, do not enable `Runtime` on every target, and do not
drop the early OOPIF attach. Inconsistent getters and prototype traces are
easier to detect than the values they try to hide.

For read-only diagnostics after building, run
`node package/cairn/scripts/doctor-linux.mjs --json` from the repo root.
For isolated integration checks, run `node scripts/linux-smoke.mjs` from
`package/cairn`; add `--headed` to verify handoff under a private Xvfb
session, or `--real-session` to preserve the current desktop's display environment
without starting Xvfb. For a Wayland-only check, run
`env -u DISPLAY node scripts/linux-smoke.mjs --real-session` from a Wayland session.
All modes use temporary profiles and local fixture pages.

Roadmap: [Linux Agent Browser Roadmap](../../../docs/roadmap-linux-agent-browser.md).
