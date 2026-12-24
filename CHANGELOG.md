## [3.2.0] - 2026-12-24

Wave 7 hardening and UX parity release (`docs/rfc-v3.2-ref-ir-import-and-ttl.md`), co-reviewed by Dot Astra 6.3 (`effort=ultra`) and Kiro CLI (`claude-sonnet-5.5` edge-case review). Runtime dependency count in `package/cairn` stays strictly at **1** (`acorn`).

- **Semantic Ref v2 (`v2.2-G1`, `package/cairn/src/refs/semantic-match.ts`)**: Added deterministic unique-only structural rebinding hard-scoped by normalized non-opaque `origin`, `frameId`, and `documentId`; rejects unknown frames, opaque `"null"` origins, prototype keys, and high-impact actions (`pay`/`delete`/`transfer`/`publish`); returns sorted `ambiguous` candidate IDs without collapsing to top-1 or falling back to v1; re-exported via `linux/stale-heal.ts`.
- **Data-Only IR Preflight (`v2.2-G2`, `package/cairn/src/worker/preflight.ts`)**: Added `acorn`-based single-expression pure data parser outputting recursively frozen null-prototype IR (`node:vm` untrusted); rejects directives, calls, identifiers, regex, BigInt, unsafe integer literals (inspected via `node.raw`), duplicate/canonicalized keys, and overflowed texture/vertex budgets; traps `RangeError` as `PREFLIGHT_DEPTH_EXCEEDED`.
- **Safe Bookmark Importer (`cairn import`, `package/cairn/src/import-profile.ts`)**: Added dry-run-default Chromium Bookmarks JSON and Netscape HTML importer (`0600` atomic write + parent-dir `fsync`); refuses `Cookies`, `Login Data`, `Local State`, SQLite journals, symlinks (`O_NOFOLLOW` + `lstat`/`fstat` dev/ino match), FIFOs, directories, and files `> 4 MiB`; decodes numeric HTML entities and checks percent-encoded/double-encoded query & `#fragment` credential keys; binds `--expect-digest` to the normalized filtered plan plus options (`format`, `allowQuery`).
- **Honest OS Isolation Budget & 30-min Idle-TTL Guard (`v2.2-G3`, `package/cairn/src/linux/isolation-budget.ts`, `task-spaces.ts`)**: Reports `ENFORCED | UNSUPPORTED | DENIED` honestly with `classifyIsolationErrno`, POSIX process-group kill helper, and explicit `hasRlimitWrapper` gating; adds `selectIdleReclaimableSpaces` (`30 min` default, explicit `disposable: true`, ID validation & dedupe, clock-rollback rejection) and fail-closed `isProtectedFromReclaim` guarding user/delegated/lease/draft/download/unknown items.
- **Offline 3-Arm Paired Evaluation (`package/cairn/eval/playbook-replay-3arm.mjs`)**: Evaluates `full-context`, `restricted-observation`, and `no-query` across `100` task families (`1,000` paired runs) with isolated state, fail-closed action oracle, ITT `tokens/success`, and deterministic paired-bootstrap 95% one-sided lower confidence bounds.
- **Routing & Policy Documentation**: Documented the 4-layer tool routing rule (`CLI -> lightweight browser -> Cairn persistent spaces -> isolated desktop CUA`) and draft-box-only safety policy in `docs/rfc-v3.2-ref-ir-import-and-ttl.md`.

## [3.1.0] - 2026-12-22

### Opt-in ZeroChrome rendering and license-aware fallback

- Added `video_render_remotion` to `plugins/cairn-video-studio`, with Remotion as the default engine and explicit ZeroChrome opt-in.
- Added `balanced` and `exact` fidelity modes, decoded-frame hashing, SSIM checks, unsupported-transition fallback, atomic output publication, and real-engine reporting.
- Added the host-side `CAIRN_VIDEO_ZEROCHROME_LICENSE_ACK=1` acknowledgment gate, external engine configuration, and license/distribution documentation.
- Validation: 33 plugin tests plus real MP4/PNG rendering, unsupported-transition fallback, exact-fidelity fallback, and CI `test` / `bench` checks.

# Changelog

Notable changes to Cairn, an independent Linux Chrome/CDP host derived from
ego lite (MIT, © CitroLabs). Cairn was formerly published as `ego-lite-linux`.

Cairn releases follow SemVer (`1.0.0+`; previously `0.N.M`). The harness API and the printed Skill guide keep
the upstream `2.2.1` version so they keep matching the ego-browser contract
Cairn implements; older `2.2.1-linux.N` packages came before the rename.

## [3.0.0] - 2026-12-10

Major native C++ Chromium migration release (`docs/rfc-v3.0-native-chromium-cpp.md`, `cairn-chromium/` overlay on Chromium `159.0.8154.58`).

- **Native C++ `cairn-chrome` & `CairnAgentHost` Unix Socket CDP**:
  - Replaced `--remote-debugging-pipe` with an in-process C++ `cairn::CairnAgentHost` over `$XDG_RUNTIME_DIR/cairn-cdp-*.sock` (`0600`, `flock` stale-socket cleanup), eliminating `AutomationControlled` (`navigator.webdriver === false`) so `accounts.google.com` sign-in succeeds natively.
- **Kernel-Level `CairnAuthFirewall` & Infobar Suppression**:
  - Enforced C++ CDP firewall inside `CairnAgentHost::DispatchProtocolMessage` denying `Network.getAllCookies`, `Network.getCookies`, `Storage.getCookies`, `Page.addScriptToEvaluateOnNewDocument`, and `Runtime.evaluate` on `accounts.google.com` (`-32000 CAIRN_FIREWALL_DENIED`), and suppressed the missing Google API keys infobar.
- **Native `CairnSpaceSidebarView` & Zero-Electron `.deb` Cutover**:
  - Added native Views `CairnSpaceSidebarView` synced with `TabGroupModel` and `cairn_spaces.json` persistence, flipped `resolveCdpBackend` default to `"chromium"` when `cairn-chrome` is installed (preserving `CAIRN_BACKEND=electron` as a 1-release escape hatch), and locked SemVer `3.0.0` across `package/cairn`, `package/cairn-shell`, `home.html`, `docs/assets/*.svg`, and `README*.md`.

## [2.5.0] - 2026-12-10

Cumulative runtime, desktop shell, skill-governance, supply-chain, and 3D toolchain release spanning v2.2.0 through v2.5.0 (`docs/rfc-v2.2-3d-repro-toolchain-recorder.md` through `docs/rfc-v2.5-trusted-chrome-space.md`; runtime `dependencies` remain strictly `1`: `acorn` in `package/cairn`, `0` in `package/cairn-shell`, `0` in `plugins/cairn-3d-studio`).

- **Trusted Chrome Space, Official `DevToolsActivePort` Bridge & Dual-Lock Firewall (`v2.5.0`, `docs/rfc-v2.5-trusted-chrome-space.md`)**:
  - Added `TrustedChromeBridge` (`package/cairn/src/linux/`) reading `DevToolsActivePort` over `ws://127.0.0.1` for official Google Chrome sessions and cleaned `launcher.ts` defaults so system Chrome launches without login-polluting flags or disabled sign-in preferences.
  - Added the Trusted Chrome Handoff Bar, omnibox focus/sync fix, opt-in Google auth router, and Dual-Lock Firewall controls in `package/cairn-shell`.
- **Autonomous Supply-Chain Governor & RFC 8252 Auth Handoff (`v2.4.0`, `docs/rfc-v2.4-autonomous-supply-chain-governor.md`)**:
  - Added `package/cairn/src/supply-chain/` fail-closed security auditor, SHA-256 lockfile verification, staged quarantine-before-swap auto-updater, CLI subcommands, and offline MCP tools.
  - Added declarative external backend registry (`plugins/backends.json`) with Sculta/Forma alias discovery and license isolation in `plugins/cairn-3d-studio`, plus RFC 8252 un-instrumented system-browser auth handoff with SPA/env isolation in `cairn-shell`.
- **Unified 5-Layer Skill Governor & Camera Craft (`v2.3.0`, `docs/rfc-v2.3-skill-governor-and-camera-craft.md`)**:
  - Added `package/cairn/src/skill-governor/` with 5-layer skill registry, conflict auditor, progressive disclosure compiler, CLI, and MCP integration.
  - Bundled `cairn-camera-craft` skill and added `camera_craft_get_playbook` / `camera_craft_validate_plan` MCP tools (`6 -> 8` tools) in `plugins/cairn-video-studio`.
- **3D Repro Toolchain & Fight Director v2 (`v2.2.0`, `docs/rfc-v2.2-3d-repro-toolchain-recorder.md`)**:
  - Added declarative `blender_build_assembly` (`14 -> 15` tools in `plugins/cairn-3d-studio`), upgraded `cairn://3d` with 50/50 split arena, binary GLB 2.0 rig loader, `qaAudit`, and `studioRecorder`, expanded `threejs_devtools` CDP MCP with `qa_audit` / `studio_action` / `record_video`, and upgraded `cairn-fight-director` to v2.0.0 with featured cinema marketplace catalog.
- **Full-Stack `2.5.0` Lockstep**: Synchronized `package/cairn`, `package/cairn/src/version.ts`, `package/cairn/assets/home.html`, `docs/assets/*.svg`, `docs/rfc-v2.5-trusted-chrome-space.md`, and multilingual `README*.md` (`0` emojis).

## [2.1.0] - 2026-12-08

Deterministic 3D and browser productivity toolchain release (`docs/rfc-v2.1-threejs-cdp-mcp-blender-bridge.md`): native CDP `threejs_devtools` MCP inspection and live editing (`17 -> 18` tools), offline zero-CDN `cairn://3d` WebGL2 PBR 3D Studio tab + AI Cockpit launcher, 13 curated Three.js r186 skills + `cairn-3d-toolchain`, clean-room MIT process-isolated Blender bridge (`7 -> 14` tools) with 8-IOC StealC v2 supply-chain guard, and `CausalPlaybookStoreV2` blind-audit hardening (runtime `dependencies` remain strictly `1`: `acorn` in `package/cairn`, `0` in `package/cairn-shell`, `0` in `plugins/cairn-3d-studio`).

- **Native CDP `threejs_devtools` MCP Tool (`package/cairn/src/mcp/threejs-devtools.ts`, `tools.ts`, `runtime.ts`)**:
  - Expanded MCP tool surface `17 -> 18` with `threejs_devtools` supporting 7 structured actions (`detect`, `inspect`, `material_patch`, `light_tune`, `camera_pose`, `perf_stats`, `capture_frame`), prioritizing `window.__cairnThreeDevTools` v1 before R3F, `window.__THREE_DEVTOOLS__`, global `THREE`, and WebGL/WebGPU fallback probing.
  - Enforced `assertSafeToolSurface()`, bounded BFS (`maxNodes` `1..500`, `maxDepth` `1..24`) with `128 KB` JSON cap, untrusted output envelope, and `EGO_POLICY_DENIED` blocking on mutating actions (`material_patch`, `light_tune`, `camera_pose`) under `EGO_MCP_READONLY=1` / `CAIRN_MCP_READONLY=1`.
- **Offline `cairn://3d` WebGL2 PBR 3D Studio Tab & AI Cockpit Launcher (`package/cairn-shell/src/studio/`, `tab-views.ts`, `shell-app.ts`, `cockpit.{html,ts}`)**:
  - Added sandboxed `cairn://3d` route resolving to local `dist/studio/3d-studio.html` (`<meta>` strict `connect-src 'none'` CSP, zero CDN, zero `preload-ui.cjs` / `UI_IPC` privilege, natively inspectable over CDP) plus one-click "3D Studio" launcher in AI Cockpit.
  - Built zero-dependency Cook-Torrance GGX WebGL2 PBR studio implementing frozen `window.__cairnThreeDevTools` v1, GLB/OBJ/STL exporters, and demand-driven dirty-flag rendering (`idleDrawDelta === 0`, `32.73%` live CDP viewport diff, `VISUAL_PASS`).
- **Curated Three.js r186 Skills & `cairn-3d-toolchain` (`skills/`, `plugins/cairn/skills/`)**:
  - Bundled 13 curated Three.js r186 skills (`threejs-animation` through `threejs-textures`, WebGL + WebGPU/TSL) plus unified `cairn-3d-toolchain` workflow skill mirrored via `14/14` relative symlinks under `plugins/cairn/skills/` (`0` literal emojis).
- **Clean-Room MIT Process-Isolated Blender Bridge & Supply-Chain Guard (`plugins/cairn-3d-studio/src/blender-bridge.mjs`, `blender-worker.py`, `external-cli.mjs`, `mcp-server.mjs`)**:
  - Expanded `MCP_TOOLS` `7 -> 14` with 7 typed Blender tools (`blender_probe`, `blender_scene_info`, `blender_create_primitive`, `blender_transform`, `blender_assign_pbr`, `blender_export_glb`, `blender_render_preview`) executed via isolated subprocess flags (`--background --factory-startup --disable-autoexec --python-exit-code 1`, `shell: false`, zero GPL-3.0 code).
  - Enabled `CAIRN_BLENDER_DISABLE_ARBITRARY_SCRIPT=1` default fail-closed kill switch on `runExternalBackend` and added an 8-IOC StealC v2 supply-chain denylist (`CAIRN_BLENDER_IOC_BLOCKED`) plus bounded non-symlink local addon scanner.
- **`CausalPlaybookStoreV2` & Blind-Audit Hardening (`package/cairn/src/engine/causal-playbook-store.ts`)**:
  - Closed all 7 blind-audit P0–P2 findings: outward/inward `structuredClone` record isolation, case-insensitive `Content-Type` plaintext gate with placeholder sanitization, multi-`{{cred:` scanning, `AggregateError` flush durability, `unlink`-before-evict / dirty-preserving LRU eviction (`amortizedSpeedup: 15.71x`), and `2.1.0` full-stack lockstep (`0` emojis).

## [2.0.0] - 2026-12-08

Wave 4 capabilities (`P2-1` AI Cockpit sidebar, `P2-2` opt-in system tray, `P2-4` standalone `plugins/cairn-3d-studio`), algorithmic hot-path performance overhaul across all three Cairn surfaces, blind-audit security/reliability hardening, and `ENOTEMPTY` CI flake root-cause resolution (runtime `dependencies` remain strictly `1`: `acorn` in `package/cairn`, `0` in `package/cairn-shell`, `0` in `plugins/cairn-3d-studio`).

- **Wave 4 — AI Cockpit Sidebar, Opt-In Tray & `plugins/cairn-3d-studio` (`docs/rfc-v2.0-wave4-cockpit-tray-3d-studio.md`)**:
  - **`P2-1` Collapsible AI Cockpit Sidebar (`package/cairn-shell`)**: Lazy `WebContentsView` (`cockpitView === null` until toggled via `#cockpit-toggle` or `Ctrl+Shift+A`) loaded from `cairn-ui://shell/cockpit.html` inside `cairn-internal-ui` (`connect-src 'none'`), backed by main-process `CockpitBridge` (offline slash commands `/help`, `/status`, `/tabs`, `/spaces`, `/theme <name>`, or loopback-only `CAIRN_COCKPIT_ENDPOINT` with `redirect: "error"` SSRF block, `AbortSignal.timeout(15_000)`, `256 KiB` cap, and `{ title, origin, tabCount, spaceCount }` sanitization) across all 6 themes (`dark`, `light`, `aurora`, `amber`, `crimson`, `paper`).
  - **`P2-2` Opt-In System Tray (`package/cairn-shell/src/main/tray.ts`)**: `KeepAliveStateMachine` gated strictly on `CAIRN_KEEP_ALIVE=1`, unset `CAIRN_SHELL_SOCK`, and GUI display availability (default OFF; `0` lingering processes on CLI/agent runs).
  - **`P2-4` Standalone 3D Studio (`plugins/cairn-3d-studio`)**: Zero-dependency pure-JS BSP Boolean CSG kernel, `.glb`/`.stl`/`.obj` exporters, `realpath`-verified `path-guard`, optional Forma/Blender CLI adapter, loopback WebGL2 Studio (`127.0.0.1:0`), and 7-tool stdio MCP server.
- **Verified Algorithmic Performance Overhaul (`bench_v2_perf.mjs`, SHA-256 `b842ce850f68daa10058736b6312718a8dd681d77d878c1434f8090e3c3788ac`, Node `v22.23.5`, `linux-x64`, 1 warmup + 5 timed trials)**:
  - **`plugins/cairn-3d-studio`**: `revision`-keyed caches cut `3d.inspect_same_rev_50x` **`759.01 ms -> 0.0110 ms`** (**69,001x** faster; heap `12,761 KB -> 0.68 KB`, **18,766x** lower), `3d.exportObj_scene_10x` **`169.72 ms -> 0.0064 ms`** (**26,519x** faster; heap `33,612 KB -> 0.68 KB`, **49,429x** lower), `3d.exportStl_scene_10x` **`24.02 ms -> 0.0108 ms`** (**2,224x** faster; heap `15,358 KB -> 0.68 KB`, **22,585x** lower), and `3d.exportGlb_scene_10x` **`17.15 ms -> 0.0095 ms`** (**1,805x** faster; heap `26,047 KB -> 0.68 KB`, **38,304x** lower); `ETag`/`304` HTTP serving accelerated `3d.http_scene_json_30x` **`486.66 ms -> 11.25 ms`** (**43.2x** faster; heap `64,251 KB -> 1,952 KB`, **32.9x** lower) and `3d.http_scene_glb_30x` **`92.44 ms -> 18.05 ms`** (**5.1x** faster; heap `13,549 KB -> 2,367 KB`, **5.7x** lower); uncached AABB broad-phase CSG sped up `3d.loadDemoScene_csg` **`509.71 ms -> 19.43 ms`** (**26.2x** faster; heap `16,389 KB -> 4,581 KB`, **3.6x** lower), uncached OBJ `3d.exportObj_fresh_10x` **`179.49 ms -> 26.84 ms`** (**6.7x** faster; heap `32,378 KB -> 18,479 KB`, **1.8x** lower), and uncached GLB `3d.exportGlb_fresh_10x` **`17.77 ms -> 5.95 ms`** (**3.0x** faster; heap `25,650 KB -> 14,427 KB`, **1.8x** lower); WebGL2 Studio converted to demand-driven dirty-flag RAF (`drawCount=1` on frame 1, `idleDrawDelta=0` over 1,000 ms stationary window, vs 60fps spin; `VISUAL_PASS`).
  - **`package/cairn-shell`**: `WeakMap` precompiled index + 2-char inverted postings + bounded LRU sped up `shell.omnibox_rank_2500_300x` **`498.99 ms -> 0.4011 ms`** (**1,244x** faster; cold selective queries `~335x`; heap `6,147 KB -> 191.08 KB`, **32.2x** lower).
  - **`package/cairn` Core**: Length guard + single prefilter + shared frozen empty array sped up `core.matchPromptInjections_10k` **`12.65 ms -> 4.62 ms`** (**2.7x** faster; heap `318.91 KB -> 6.71 KB`, **47.5x** lower); `core.buildSnapshotResult_500_50x` improved **`55.13 ms -> 10.85 ms`** (**5.1x** faster; heap `13,829 KB -> 5,240 KB`, **2.6x** lower); `core.computeLayout2d_500_25x` improved **`21.13 ms -> 9.37 ms`** (**2.3x** faster; heap `12,579 KB -> 12,002 KB`).
  - **Honest RSS Note**: Baseline Electron/Chromium + Node.js resident RSS (`~120–180 MB`) is bounded by OS/V8/Blink binary pages; the `>1,000x` memory wins are verified per-operation heap allocation / GC churn reductions on hot paths.
- **Blind-Audit Hardening, `ENOTEMPTY` Flake Fix & Property Tests (`docs/rfc-v2.0-perf-hardening-release.md`)**:
  - Drained async `LinuxHost` baseline/audit writes on close, resolving the `diff-baseline-store.test.mjs` `ENOTEMPTY` teardown race.
  - Hardened `CockpitBridge` authority/credential rejection (`http:///@127.0.0.1`, `http:/\@127.0.0.1`), `ABORTED` vs `TIMEOUT` classification, monotonic `requestSeq` + 200-message transcript cap, `cairn:cockpitQuery` session/URL sender checks, idempotent `beginQuitAndSaveSession`, `build.mjs` missing-file throws, and seeded property-based equivalence suites.
- **Full-Stack `2.0.0` Lockstep**: Synchronized `package/cairn`, `package/cairn-compat`, `package/cairn-shell`, `src/version.ts`, `assets/home.html`, `docs/assets/*.svg` (8 infographics), `docs/release.md`, and `docs/rfc-v2.0-*.md` (`0` emojis).

## 1.9.0 - 2026-12-08

Native `cairn-shell` desktop browser release with multi-window isolation, `.deb` packaging slimming (`126M`), Tier-2 AX anti-injection hardening, SDK/`doctor --json` ergonomics, OAuth wrapped-URL paste sanitization, lazy session restore, and omnibox autocomplete (runtime `dependencies` remain strictly `1`: `acorn` in `cairn`, `0` in `cairn-shell`).

- **Multi-Window Isolation & Launch Semantics (`package/cairn-shell`, `package/cairn/src/run.ts`, `cairn-fast-open.c`, `host.ts`, `assets/home.html`)**:
  - `cairn open` with no URL now defaults to opening a new cascaded window (`+32, +32`, wrapping every 7 windows); `cairn open <URL>` opens a tab in the active window unless `--new-window` is passed; added `--focus` (mutually exclusive with `--new-window`, exits `2`). Cold start continues adopting the initial boot tab so launch produces strictly `1` window.
  - Added per-window `windowId` scoping across `TabSummary`, `ShellState`, `WindowManager` overlays, `TabViewManager` active spaces/find state/keyboard shortcuts, UI IPC sender resolution, and `topbar.ts` tab strips; closing the last tab of a secondary window closes that window (single-window home fallback and zero-background-process exit on last window close preserved).
  - Enabled popup/`new-window` handling in `setWindowOpenHandler`, passed `noopener,noreferrer,popup` from `home.html` new-window actions, added `Open Link in New Window` to page context menu, and cleared `tabIdByTargetId` / `targetIdByTabId` maps on `Target.targetDestroyed`.
- **Window-Open Burst Reduction (`package/cairn-shell/src/main/{security,shell-app,window-manager,tab-views}.ts`)**:
  - Enabled Chromium `--process-per-site` by default via `shouldEnableProcessPerSite()` (opt out with `CAIRN_PROCESS_PER_SITE=0`), eliminating warm per-window renderer forks (`+2 -> +0` renderers across 4 windows; installed `Private_Dirty` delta `43.5 -> 19.7 MiB/win` `-54.6%`, `PSS` delta `71.5 -> 44.5 MiB/win` `-37.8%`, `RSS` delta `275.1 -> 70.1 MiB/win` `-74.5%`, warm `x11Viewable` `68.2 -> 46.9 ms` branch / `52.5 ms` installed warm-cache) while preserving cross-origin, cross-partition (TaskSpace), and internal-UI-vs-web process isolation with sandbox enabled.
  - Cached the decoded window `NativeImage` per `WindowManager` instance instead of re-reading/decoding on every window open.
  - Skipped recording bundled `home.html` URLs in `history.jsonl` (`8 -> 0` noise lines across 4 windows; user `file://` pages remain recorded).
- **P0 Security Hardening (`package/cairn-shell/src/main/{security,shell-app,tab-views,window-manager}.ts`)**:
  - Added default-deny permission allowlists (`fullscreen` and `clipboard-sanitized-write` for web; `clipboard-sanitized-write` only for internal UI), fail-closed `setDevicePermissionHandler`, `will-navigate` + popup lock on internal `cairn-ui://shell/` views, fail-closed `certificate-error` handling with origin-only logging, removed `http:` from `INTERNAL_UI_CSP` `img-src`, and fixed standalone `resolveHomeUrl` fallback to `/opt/cairn/lib/out/assets/home.html`.
- **`P0-1` Tier-2 AXTree `opacity < 0.05` Anti-Injection Filter (`package/cairn/src/linux/snapshot-ax.ts`, `snapshot-ax.test.mjs`)**:
  - Filtered covert near-zero-opacity (`opacity < 0.05`) DOM text nodes from live Tier-2 Chrome `page.snapshot()` AXTree output (closing the `opacity:0.001` trap surfaced during `1.8.0` Kimi CLI E2E testing while preserving accessible off-screen labels/clean fast-gate latency).
- **`P0-2` SDK & `doctor --json` Ergonomics (`package/cairn/src/page-model.ts`, `src/linux/doctor.ts`)**:
  - Made `task.finish()` options argument optional (`task.finish()` works alongside `task.finish({})`); added 2-arg `page.waitForFunction(fn, opts)` overload alongside `(fn, arg, opts)`.
  - Promoted `shellMode` (`"native" | "chrome"`) and `summary` to top-level `cairn doctor --json` output and clarified on-demand `host` diagnostic wording (`"Linux host not running (benign before first launch; host starts automatically on demand)"`).
- **`P0-3` SSOT Documentation Alignment (`AGENTS.md`, `docs/rfc-v1.9-native-shell.md`)**:
  - Synchronized `AGENTS.md` MCP tool count (`17`) and `docs/rfc-v1.9-native-shell.md` Section 3 contracts (`INTERNAL_UI_CSP`, `OverlayKind` with `"history"` + `"omnibox"`, `TabSummary.windowId`, `ShellState.windowId`, `onFocusOmnibox`).
- **`P0-4` Google OAuth Wrapped-URL Paste & Navigation Sanitizer (`package/cairn-shell/src/main/types.ts`, `src/ui/shared.ts`, `src/ui/topbar.ts`)**:
  - Added `sanitizeHttpNavigationUrl()` in `normalizeNavigationInput()` and `#omnibox-input` `paste` handler to collapse terminal line-wrap breaks (`[ \t]*[\r\n]+[ \t]*`), multi-space wrap padding (`[ \t]{2,}`), and stray authority spaces in `https?://` URLs while preserving single spaces in query/path and leaving `file://`/search queries untouched.
- **`P1-1` Lazy Session Restore & Quit Persistence Hardening (`package/cairn-shell/src/main/{persistence,tab-views,shell-app}.ts`)**:
  - Added bounded lazy session restore for `shared` and `profile` spaces only (strictly never `ephemeral`), restoring inactive tabs as lazy placeholders until selected; hardened `sanitizeSessionSnapshot` active-space/tab alignment, `atomicWriteFile` temp-file cleanup on failure, non-stranding `saveSession` error recovery, and `before-quit` exit-code / flush resilience.
- **`P1-2` Omnibox Autocomplete (`package/cairn-shell/src/ui/{topbar,overlay,omnibox-rank}.ts`, `overlay.html`)**:
  - Added zero-new-IPC omnibox ranking and suggestion dropdown wired over `BroadcastChannel` with keyboard navigation and mousedown race guards.
- **Packaging Slimming, AppArmor 4.0 & CI (`skills/ego-browser/scripts/build-deb.sh`, synced plugin mirror, `.github/workflows/ci.yml`)**:
  - Routed both `open` and `theme` in `/usr/bin/cairn` through `cairn-fast-open` for zero-restart instant theme switching on native shell.
  - Staged only `node/bin/node` (+ `LICENSE`) stripped via `strip --strip-unneeded` (`CAIRN_BUNDLE_NODE_STRIP=1` default, `120M -> 103M`, `include/lib/share` removed, host `NODE_SRC` untouched), cutting `.deb` `Installed-Size` from `485,228 KB` to `382,408 KB` (`-21.19%` / `-100.4 MiB`) and compressed `.deb` size to `126M` (`131.3 MB`).
  - Staged `/opt/cairn/shell/apparmor-cairn` and gated installation to `/etc/apparmor.d/cairn` in `postinst` on `[ -f /etc/apparmor.d/abi/4.0 ]` (Ubuntu 24.04+; safely skipped on Ubuntu 20.04/22.04), unloading via `apparmor_parser -R` before removal in `postrm`.
  - Wired `cairn-shell` main + UI tests, cached SHA-256-verified Castlabs Electron `v45.5.0+wvcus` download, and `cairn-*` release archive naming in `.github/workflows/ci.yml`.
- **Verification**: `1,548/1,548` `package/cairn` tests PASS + `42/42` `cairn-shell` main tests PASS + `11/11` `cairn-shell` UI tests PASS; `package/cairn` runtime deps strictly `1` (`acorn`), `package/cairn-shell` `0` runtime deps.

## 1.8.0 - 2026-12-07

Engine slimming, Tier-1 quiescence fast-settle, and spatial layout acceleration release (runtime `dependencies` strictly locked at `1`: `acorn`).

- **Engine & DOM Deduplication (`src/engine/cdp-shared.ts`, `src/engine/dom-shared.ts`, `src/engine/fast-http-engine.ts`, `src/engine/worker-spa-engine.ts`, `src/engine/worker-spa-dom.ts`)**:
  - Consolidated shared DOM and CDP helpers, reducing production TypeScript by `-728` LOC (`99,623 -> 98,895` across `123` source files) and shrinking the bundled CLI payload by `-24,127 B` (`2,529,334 B`) while keeping runtime `dependencies` locked at `1` (`acorn`).
- **Tier-1 `WorkerSpaEngine` Quiescence Fast-Settle & Thread Isolation (`src/engine/worker-spa-engine.ts`, `src/engine/worker-spa-runtime.ts`, `src/engine/worker-spa-protocol.ts`)**:
  - Added causal zero-idle quiescence fast-settle (`quiescenceP50Ms` `77 -> 42 ms`, `vueVirtualScroll` p50 `43.752 -> 4.718 ms`) plus opt-in `isolationMode: "thread"` (`worker_threads`).
- **`layout-2d.ts` Spatial Grid & Randomized Oracle Property Tests (`src/engine/layout-2d.ts`, `src/engine/layout-2d.test.mjs`)**:
  - Added spatial grid hit-testing and table-driven `parseBoxSides` (`layout2d500Nodes` p50 `3.049 -> 0.752 ms`, `0.365 ms` warmed), guarded by 16-seed randomized oracle property tests.
- **Native C99 Acceleration Boundary Probe (`scripts/bench/native-accel-bench.mjs`)**:
  - Added an empirical benchmark showing V8 JIT achieves ~5 ms Tier-1 quiescence and documenting IPC/marshaling crossover boundaries.

## 1.7.0 - 2026-12-06

"Tabbit Leap" autonomous workflow, memory, scoped session, and artifact export release (runtime `dependencies` strictly locked at `1`: `acorn`).

- **Zero-Plaintext Demonstration Playbook Compiler (`src/record-playbook.ts`, `src/record-playbook.test.mjs`)**:
  - Added `cairn record <compile|list|inspect|delete>` (`runRecordCli`) converting recorded step or causal traces into `CausalPlaybookStoreV2` playbooks (`0o700`/`0o600`), linearly scrubbing headers, cookies, query parameters, JSON/form bodies, literal tokens, and known secrets into `{{cred:...}}` or `cred://` placeholders (`--cred-style template|uri`), rejecting symlinks, and enforcing an 8 MiB trace cap.
- **Zero-Trust Bitmask Cron Scheduler (`src/scheduler.ts`, `src/scheduler.test.mjs`)**:
  - Added `cairn schedule <add|list|get|pause|resume|remove|next|tick>` (`runScheduleCli`) with Vixie Cron (`DOM`/`DOW` union, `dow=7`, macros/`@every`, century non-leap year 2100 handling, 8-year search cap), per-job `spaceId` isolation, `read-only` vs fail-closed `barrier-commit` policy, atomic `0o700`/`0o600` persistence with corrupt-file quarantine, and `maxSteps` / `timeoutMs` / `maxConsecutiveFailures` circuit breakers.
- **PSL-Guarded Scoped Session Teleport (`src/teleport.ts`, `src/teleport.test.mjs`)**:
  - Added `--domain <pattern>` scoping (`exact` and `*.domain` wildcard) to `cairn teleport <export|import>` with `PUBLIC_SUFFIX_BLOCKLIST` and PaaS suffix fail-closed checks, raw IP rejection, Punycode/trailing-dot normalization, `__Host-` wildcard drop & non-downgrade guarantees, HTTPS-only storage filtering, concrete AAD origin preservation, and audit counters.
- **Sanitized Offline Snapshot Archive & BM25+ Assembly (`src/snapshot-archive.ts`, `src/snapshot-archive.test.mjs`)**:
  - Added `cairn archive <add|list|get|delete|search|context>` (`runArchiveCli`) stripping covert prompt injections (invisible chars, hidden HTML blocks, comments, boundary tags), deduplicating by SHA-256 and `(url, snapshotEpoch)`, indexing with Lucene non-negative IDF BM25+ (including CJK bigrams and `O(k)` rare-term postings scans), and assembling cross-space-isolated, surrogate-pair-safe `--max-tokens` `@id` context blocks.
- **Hardened Multi-Format Artifact Exporter (`src/artifact-export.ts`, `src/artifact-export.test.mjs`)**:
  - Added `cairn export --format <html|csv|json|md>` (`runExportCli`) rendering CSP `script-src 'none'` 6-char escaped HTML with safe `http`/`https` `--linkify`, RFC-4180 CSV with universal header/cell formula neutralization (`--strict-csv-numbers`, `--bom`), raw-HTML-free Markdown, and cycle/BigInt/prototype-safe JSON (`0o600` atomic `--out` write rejecting symlinks and executables).

## 1.6.0 - 2026-12-06

- **Elastic Multi-Profile Task Spaces (`src/linux/task-spaces.ts`, `src/linux/host.ts`, `src/linux/task-spaces-quota.test.mjs`, `src/linux/task-spaces.test.mjs`)**:
  - Added opt-in PSS-driven elastic per-space tab limits (`resolveElasticTabLimit()`, ceiling `24`, healthy `<65%` -> `16`/`24`, warm `65%-85%` -> `12`, pressure `>=85%` -> base quota + reclaim) wired into `LinuxHost.enforceQuota()` behind `CAIRN_ELASTIC_TABS=1` (with `||` fallback over `EGO_ELASTIC_TABS`), while keeping default 1-arg `normalizeQuota()` strictly at `tabs: 8`.
  - Added deterministic multi-profile discovery (`discoverProfiles()`, `"Default"` always index `0`), profile-by-space matrix planner (`planProfileSpaceMatrix()`, up to 25 isolated spaces), and same-profile-only spillover planner (`planTabSpillover()`, forbidding cross-profile spillover). Measured `planProfileSpaceMatrix(5x5) + resolveElasticTabLimit` latency: **`0.0067 ms` p50 / `0.0289 ms` p99** (`2,000` iters).
- **Zero-Plaintext Encrypted Session Teleportation (`src/teleport.ts`, `src/linux/cookies.ts`, `src/run.ts`, `src/teleport.test.mjs`)**:
  - Added `cairn teleport <export|import|inspect|revoke>` backed by `StorageStateBundleStore` (`AES-256-GCM`, `0o600`, origin-bound AAD), strict `https://` / loopback `http://` origin allowlist (`canonicalTeleportOrigins()`), 8 MiB file-size cap, fail-closed `TELEPORT_CONFIRMATION_REQUIRED` (exit `2`), and zero-plaintext receipts. Measured end-to-end `export -> inspect -> import` round-trip (`20` cookies + `50` localStorage keys): **`1.295 ms` p50 / `6.134 ms` p99**.
  - Hardened `normalizeCookieBundle()` with `{ strictHostPrefix: true }` closing the `__Host-` cross-origin & subdomain-promotion gap: rejects leading-dot `domain`, enforces exact host match (no subdomain promotion), and requires `https:` (or loopback `http:`) URLs before clearing `domain = ""`, while keeping default 3-arg compatibility untouched.
- **Cross-Agent 3-Tier Router & Fail-Closed Layer 0 Private-Surface Guard (`src/router.ts`, `src/run.ts`, `src/router.test.mjs`)**:
  - Added `cairn router <install|doctor|guard>` supporting idempotent marker-scoped installation for Claude Code, Codex, and Antigravity (`--dry-run`, `--home`, `--strict` doctor) without touching `plugins/cairn/` pure-Skill isolation (`40/40 PASS`).
  - Added deterministic 4-tier routing (`blocked`, `tier1_cli_api`, `tier2_cairn_web`, `tier3_cua_desktop`) and Layer 0 fail-closed private-surface guard blocking personal messengers, vaults, and Notification Center with compound work exemptions (`WeCom`/`企业微信`, `Official Accounts`/`微信公众号`, `WeRead`/`微信读书`), Unicode NFKC + `\p{Cf}` format-character stripping (blocking `U+00AD`/`U+202E` smuggling), and desktop anti-bypass guards (`$VAR`, `$(...)`, backticks, `xargs`, `batch`, `bash`/`zsh`/`python`/`node`/`perl`/`ruby`/`osascript`/`php`/`pwsh` script wrappers, and shell pipes/redirection `|`/`<`). Measured `evaluateRouterGuard + routeTaskTier` pair latency: **`0.1952 ms` p50 / `0.4340 ms` p99** (`2,000` iters).
- **Monotonic `snapshotEpoch` & Origin-Bound Ref Anti-Drift (`src/page-ref-registry.ts`, `src/linux/stale-heal.ts`, `src/page-model.ts`, `src/page-ref-registry.test.mjs`)**:
  - Added monotonic per-target `snapshotEpoch`, `currentEpoch()`, `getRefMeta()`, `parseEpochRef()` (`@e<epoch>:<ref>`), `verifyRefEpochAndOrigin()`, and `invalidateChangedOrigins()` while preserving `RefMap.get()`'s exact 6-key shape and legacy `PageRefState` ledgers.
  - Wired zero-extra-CDP frame origin capture from existing `Page.getFrameTree` responses in `page-model.ts`, blocking cross-origin, opaque (`"null"`, `"about:blank"`, `"data:"`), and unstamped-epoch stale-ref healing (`staleReason: "origin_changed"`). Measured `verifyRefEpochAndOrigin + invalidateChangedOrigins` (`100` refs): **`0.0922 ms` p50 / `0.2131 ms` p99** (`2,000` iters).
- **Verification & Security Sign-Off**:
  - Runtime `dependencies` strictly locked at `1` (`acorn`); `package/cairn` `1,396/1,396` tests PASS (`0` fail, `0` skip); `plugins/cairn` `40/40` PASS; `unslop_scan` `0` findings; independent `4 Carbon (High)` Red-Team blind security audit Round-2 **`APPROVE`** (`blind_audit_20261206_093116_f1f150`).

## 1.5.0 - 2026-12-06

- **Zero-Trust Credential Vault & Process-Cached OS Keychain (`src/security/credential-store.ts`, `src/security/credential-store.test.mjs`)**:
  - Added direct `CAIRN_*` precedence over `EGO_*` (`CAIRN_CREDENTIAL_DIR`, `CAIRN_CREDENTIAL_KEY`, `CAIRN_CRED_*`, `CAIRN_CREDENTIAL_KEYCHAIN`) so programmatic SDK callers bypassing CLI `applyCairnEnvAliases()` resolve consistently while preserving byte-identical v1 `AES-256-GCM` (`AAD = "${service}.${field}"`) ciphertext compatibility.
  - Added bounded (`<= 64` LRU) process-level `Promise<Buffer | null>` master-key memoization (`clearCredentialKeyCache()`), keyed with SHA-256 of `DBUS_SESSION_BUS_ADDRESS` and env keys, coalescing concurrent lookups while evicting `null` / rejected results so transient keychain locks recover cleanly. Isolated warm paired median overhead: **`-0.0015 ms`** (`p10=-0.0213 ms`, `p90=+0.0248 ms`, zero extra forks across `200` warm lookups).
  - Added optional OS keychain master-key backing (`keychain: "auto" | "require" | "off"`): Linux `secret-tool` (stdin store + immediate `0 ms` fast-skip in `auto` when `DBUS_SESSION_BUS_ADDRESS` is unset) and macOS `/usr/bin/security` (`security -i` stdin store keeping master key out of `argv`/`ps`), with fail-closed `require` semantics.
- **`cred://` Handles, Same-Origin Form/Frame Binding, Multi-Encoding Redaction & L1/L2 Egress Defense (`src/security/action-policy.ts`, `src/security/audit.ts`, `src/linux/host.ts`, `src/page-model.ts`)**:
  - Extended `parseCredentialRef` and `redactCredentialRefs` to accept and mask `cred://service.field` and single-segment `cred://alias` (normalized to `{ service: alias, field: "default" }`) alongside `{{cred:service.field}}`, rejecting userinfo, port, path, query, fragment, `..`, and oversize segments.
  - Added `normalizeHttpOrigin` and `validateFormSubmitOrigin` enforcing strict `http(s)` same-origin across `pageUrl`, optional `frameUrl`, optional `baseUrl` (`<base href>` hijack defense), `formAction`, and `submitterFormAction` (`<button formaction>` override defense), plus fail-closed `allowedOrigins`.
  - Added linear-time `findEncodedSecret`, `redactSecretValues`, and L1 `inspectEgressPayload` covering raw, single/double URL-encoding (with safe UTF-16 span mapping resilient to malformed `%ZZ` and `+` spaces), Base64 & RFC 4648 §5 Base64URL (`k = 0, 1, 2` byte-offset alignment shifts + `%`-encoded forms), and case-insensitive Hex for secrets `>= 8` UTF-8 bytes; wired credential ref & optional `activeSecrets` redaction into `audit.ts` before 256-char truncation.
  - Added linear-time top-level GraphQL `isGraphQLMutation` scanner (skipping `#` comments, `,`, strings/block strings, leading fragments, duplicate `?query=` HPP, and `application/x-www-form-urlencoded` bodies) and extended `escalateForTaint` L2 dual gate (unconditional off-allowlist escalation under taint incl. GET path exfil, same-origin mutating writeback defense `POST`/`PUT`/`PATCH`/`DELETE`/GraphQL `mutation`, canonical origin comparison, strict cross-origin escalation for all `action !== "read"`, plus `PolicyRule.allowTaintedEgress`); wired `escalateForTaint` directly into `host.ts` (`requireAction`).
- **Default-On WebRTC Non-Proxied UDP Protection (`src/linux/launcher.ts`, `src/linux/launcher.test.mjs`)**:
  - Emits `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` and `--enforce-webrtc-ip-permission-check` unconditionally by default (outside `if (antiDetect)`), with explicit opt-out via `CAIRN_WEBRTC_ALLOW_NON_PROXIED_UDP=1` (overriding `EGO_WEBRTC_ALLOW_NON_PROXIED_UDP`).
- **Zero-Dependency Tier 0 PQC TLS Hybrid Probe (`scripts/bench/pqc-tls-probe.mjs`, `npm run bench:pqc`, `scripts/bench/artifacts/pqc-tls-probe-latest.json`)**:
  - Kept runtime `dependencies` strictly at **1** (`acorn: ^8.16.0`). Added zero-dep `X25519MLKEM768` probe handling Node `22.23.5` / OpenSSL `3.5.9` `getEphemeralKeyInfo() === {}` quirk via strict single-group `ecdhCurve: "X25519MLKEM768"` handshake proof; verified live across 5 public sites via HTTP `CONNECT` proxy (`3 pass` `X25519MLKEM768`, `2 skip` `server_classical_only`, `0 fail`, zero host-path leakage).
- **Red-Team Verification (`docs/rfc-v1.5-zero-trust-security.md`)**:
  - Co-designed and blindly audited with AGY Gemini Bridge (`4 Carbon`, `High`): 3 P1 bypasses & 2 P2 items caught on initial audit (`BLOCK`), patched, and re-verified (`APPROVE`). Full suite: `1,366/1,366 PASS` (`0` fail, `0` skip).

## 1.4.0 - 2026-12-06

- **Predictive Routing Cache & Escalation Demotion (`src/engine/router.ts`, `src/engine/fast-http-engine.ts`, `src/engine/hybrid-router.test.mjs`)**:
  - Added origin/path-aware `PredictiveRouteCache` in `HybridEngineRouter` so repeated dynamic routes jump directly to the learned optimal kernel without redundant Tier-0 probes, while supporting clean cross-route demotion back to lightweight kernels.
  - Hardened SPA/dynamic script escalation signals in `FastHttpDomEngine` with preserved fallback telemetry (`fast-http.test.mjs`).
- **4B Small-Model Closed-Loop Affordance & Shadow DOM Hydration Latency Peak Shaving (`src/linux/snapshot-ax.ts`, `src/driver/settle.ts`, `src/driver/page-waits.ts`, `src/driver/page-actions.ts`, `src/snapshot-result.ts`, `src/page-model.ts`)**:
  - Enriched accessible role/name affordance extraction (`snapshot-ax.ts`) and open `shadowRoot` interactive control detection in `settle.ts` (`armScript` + `armSettle` `ShadowRoot` test in `settle.test.mjs`), lifting local `Qwen3.5-4B` (`:11435`, `temp=0`, `9000` char cap, 5 tasks) closed-loop pass rate from **`3/5 (60%)` -> `5/5 (100%)`** (`7,296` total tokens, `1,490.62 ms` `browserMs` vs `@playwright/mcp` `4/5 (80%)` / `8,388.52 ms` `browserMs`).
  - Parallelized post-snapshot validation/backfill/document verification (`page-model.ts`, `snapshot-result.ts`), eliminated redundant post-snapshot and single-frame action `Target.getTargets` IPC round-trips (`#singleFrameTargets`), tuned progressive polling (`page-waits.ts`), and dispatched un-delayed click press/release concurrently (`page-actions.ts`), cutting `/shadow-dom-form` end-to-end latency from **`1,506.9 ms` -> `627.345 ms`** (`2.40x` speedup, beating `<= 650 ms` gate).
- **Verified `v1.4.0` Horizontal Benchmarks & Full-Stack Lockstep (`scripts/bench/artifacts/matrix-harness-latest.json`, `webarena-archetypes-latest.json`, `version.ts`, `assets/home.html`, `docs/assets/*.svg`)**:
  - Preserved **`16/16 (100%)`** on `webarena-archetypes` (`cairnCold` `48/48` `p50=97.405 ms`, `cairnWarm` `48/48` `p50=14.036 ms`, `6.94x` warm speedup), **`100%` (`6/6`)** covert prompt injection blocking (vs `50%` across competitors), and synchronized `1.4.0` across runtime, packages, `home.html`, SVG diagrams, docs, and benchmark harnesses.

## 1.3.0 - 2026-12-05

- **Generic HTTP-200 Bot/PoW Interstitial & Empty-DOM Escalation Hardening (`src/engine/fast-http-engine.ts`, `worker-spa-engine.ts`, `worker-spa-runtime.ts`, `bot-interstitial-escalation.test.mjs`)**:
  - Added domain-agnostic HTTP-200 bot/cookie/Anubis-PoW interstitial detection (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`) in `evaluateEscalationSignals()`, cleanly classifying `codeberg-explore` and `kernel-git` as `waf_or_challenge` without domain-specific hardcoding or bypass.
  - Added post-quiescence empty-DOM detection in `WorkerSpaEngine` so blank hydrated shells escalate automatically to Tier-2 (`crates-serde` escalated `fast-http -> worker-spa -> remote-cdp`, achieving `0` `empty_dom` false-greens).
- **Persistent Diff Baselines & Frame-Scoped Iframe/OOPIF Isolation (`src/linux/diff-baseline-store.ts`, `snapshot-diff.ts`, `snapshot-ax.ts`, `stale-heal.ts`, `host.ts`)**:
  - Added durable `DiffBaselineStore` (`diff-baselines.json`, atomic `0o700`/`0o600` persistence, LRU `64` entries, `24h` TTL, `2 MiB` cap) so incremental diff baselines survive host restarts.
  - Scoped diff keys and stale-ref heal fingerprints by `frameId` (`frameId:backendNodeId`) to eliminate cross-frame backend-node-ID collisions across same-process iframes and OOPIFs.
- **100-Run Self-Healing Playbook Benchmark & Fresh `v1.3.0` Artifacts (`scripts/bench/playbook-heal-100-bench.mjs`, `tests/bench/playbook-heal-100.test.mjs`, `scripts/bench/artifacts/playbook-heal-100-latest.json`, `live-web-latest.json`)**:
  - Added `npm run bench:playbook-heal` and `tests/bench/*.test.mjs` discovery in `npm test`.
  - Verified 100-run closed-loop execution (`Run 1` cold record `149.1 ms` -> `Runs 2-50` warm replay `1.49 ms` `p50` -> `Run 51` `401` auto-heal `125.2 ms` -> `Runs 52-100` warm replay `1.26 ms` `p50`, plus `schema_drift` `3`-violation heal in `132.3 ms`): **`32.58x`** amortized speedup (`429.1 ms` vs `13,980.0 ms` baseline), **`88.54x`** warm speedup (`1.34 ms` `p50`, `98/100` hits), and **`87.96%`** token savings (`59,196` tokens saved; `673 -> 68.96` tokens/run) with `0o700`/`0o600` zero-plaintext enforcement.
  - Re-verified 32-site online `live-web-bench` (`liveNetworkVerified: true`, Tier-2 `remote-cdp`): **`25/32` succeeded** (`24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` `escalated_ok`), `7` `waf_or_challenge` (skipped without bypass), **`0` `empty_dom`**, `0` `network_error`, `0` `timeout`; succeeded latency `mean 811.67 ms` / `p50 656.22 ms` / `p95 1950.61 ms`; `4,320 MB` est memory saved.
- **Automated Linux `.deb` Release CI & 19-Check `cairn doctor` (`.github/workflows/ci.yml`, `src/linux/doctor.ts`, `src/linux/doctor.test.mjs`)**:
  - Added automated tag-triggered GitHub Release packaging for `cairn` and `cairn-ego-compat` `.deb` artifacts plus `SHA256SUMS` checksums.
  - Expanded `cairn doctor` to `19` checks with `diff-baseline-store` and `bot-interstitial-escalation` diagnostics.
- **Full-Stack `1.3.0` Lockstep & Luminous Obsidian SVG Refresh (`src/version.ts`, `package.json`, `package-lock.json`, `cairn-compat/package.json`, `assets/home.html`, `docs/assets/*.svg`, `README.md`, `README.zh-CN.md`)**:
  - Synchronized `CAIRN_VERSION`, package manifests, `home.html`, `assets.test.mjs`, upgraded Luminous Obsidian SVGs, bilingual READMEs, benchmark docs, and roadmap to `1.3.0`.

## 1.2.0 - 2026-12-05

- **Plugin CI & Skill Script Sync (`plugins/cairn/skills/ego-browser/scripts/`, `plugins/cairn/tests/claude-plugin-mode-isolation.test.mjs`)**:
  - Synchronized `plugins/cairn/skills/ego-browser/scripts/build-deb.sh` and `install-linux.sh` with the canonical root packaging/install scripts and aligned guide assertions (`40/40` `plugins/cairn` tests passing).
- **Priority + Round-Robin + Aging Semaphore (`src/linux/locks.ts`, `src/linux/locks.test.mjs`)**:
  - Upgraded `Semaphore` (`PriorityAgedSemaphore`) with `interactive` / `normal` / `bulk` priority lanes, round-robin fairness across `spaceKey` tenants, configurable `agingWindowMs` anti-starvation promotion, and queue telemetry (`SemaphoreStats`).
- **Linux PSS Quotas, `60s/120%` Background Tab Auto-Reclaim & Profile Template Copy (`src/linux/task-spaces.ts`, `src/linux/profiles.ts`, `task-spaces-quota.test.mjs`, `profiles.test.mjs`)**:
  - Added `/proc/<pid>/smaps_rollup` PSS quota reading (`readProcessPssBytes()`, `readProcessTreePssBytes()`), `selectReclaimableBackgroundTabs()` for `60s` idle + `120%` threshold automatic background-tab reclaim, and `copyProfileTemplate()` for clean profile template cloning.
- **MCP `task_space` Quota/Bundle Normalization & `auth_state` Coverage (`src/mcp/runtime.ts`, `src/mcp/runtime.test.mjs`)**:
  - Normalized `task_space` creation `quota` (`maxTabs`, `maxMemoryMb`, `maxDownloads`), `isolation`, `cookieBundle`, and `authState` options inside `creationOptions()` / `McpRuntime`, with expanded `auth_state` import/export and strict-policy E2E coverage.
- **Verified 32-Site Online `live-web-bench` v2 Baseline (`scripts/bench/artifacts/live-web-latest.json`, `scripts/bench/README.md`)**:
  - Executed online 32-site public-web routing baseline across `6` categories (`liveNetworkVerified: true`, Tier-2 `remote-cdp`, `--require-network --timeout-ms 12000`): **`27/32` succeeded** (`84.4%` — `26` Tier-0 `fast-http`, `1` Tier-1 `worker-spa`), `5` `waf_or_challenge` (skipped without bypass), `0` `network_error`, `0` `timeout`; succeeded latency `mean 601.15 ms` / `p50 595.68 ms` / `p95 1200.22 ms`; `4,815 MB` est memory saved; `byCategory`: `static-ssr 5/5`, `docs 7/7`, `spa 6/6`, `dev-platform 4/5`, `registry 4/5`, `status-page 1/4` (honestly noting the 5 WAF sites and 2 HTTP-200 JS bot interstitials: `codeberg-explore` and `kernel-git`).
- **Full-Stack `1.2.0` Release Lockstep (`src/version.ts`, `package.json`, `package-lock.json`, `cairn-compat/package.json`, `assets/home.html`, `docs/release.md`, `README.md`, `README.zh-CN.md`, `docs/assets/*.svg`)**:
  - Synchronized `CAIRN_VERSION`, package manifests (`cairn` & `cairn-compat` / `cairn-ego-compat`), `home.html`, Linux `.deb` release artifacts (`cairn_1.2.0_amd64.deb`, `cairn-ego-compat_1.2.0_amd64.deb`), bilingual READMEs, roadmap, and architecture/benchmark SVGs to `1.2.0`, enforced by `src/linux/assets.test.mjs`.

## 1.1.0 - 2026-12-05

- **Persistent Self-Healing Causal API Playbooks (`src/engine/causal-playbook-store.ts`, `causal-playbook-store.test.mjs`)**:
  - Added `CausalPlaybookStoreV2` with atomic `0o700` directory / `0o600` file persistence under `$EGO_LINUX_STATE_DIR/playbooks-api/`, strict ID validation (`/^[A-Za-z0-9._-]{1,96}$/`), Fail-Closed `assertZeroPlaintextPlaybook()` secret gate (blocking `cookie`/`set-cookie`, un-placeholdered headers/keys/queries, JWT/`ghp_`/`sk-`/`AKIA`/literal `Bearer`, and invalid `{{cred:...}}` refs with zero bytes written), and recursive `validateResponseAgainstSchema()`.
  - Added `runDistilledOrHeal()` orchestrating browserless cache-hit execution (`>= 20x` speedup vs recorded browser flow), automatic fallback `reRecord` + re-distillation + version-bumped overwrite healing on `401`/`403`/`410`/`status_mismatch`/`schema_drift`/`missing_extractor`, and strict `autoHeal: false` fail-closed semantics (`19/19` causal tests pass).
- **MCP 17-Tool Zero-Break Exposure (`src/mcp/tools.ts`, `src/mcp/runtime.ts`, `src/mcp/runtime.test.mjs`)**:
  - Preserved exact `17`-tool surface (`8` readonly tools, `additionalProperties: false`, `assertSafeToolSurface()` clean) while exposing `enginePreference` (7-value enum on `task_space` & `navigate`), speculative CoW `tabs` actions (`fork`, `fork_inspect`, `fork_commit`, `fork_discard` + `writeBarrier`, `speculativeBranchId`, `mutationIds`, `discardAfterCommit`), and `playbook` causal API actions (`api_list`, `api_inspect`, `api_delete`, `api_run`, `origin`) using host-only `credentialProvider` injection.
- **Firefox 136.0 BiDi Hardening & Live E2E (`src/engine/firefox-bidi-engine.ts`, `scripts/firefox-bidi-e2e.mjs`)**:
  - Fixed unset-SameSite HTTP/HttpOnly cookie dropping via safe normalization in `dehydrate()`, isolated `storageKey` (`userContext` + `sourceOrigin`) cookie partitioning, graceful fallback when Firefox 136 lacks `network.addDataCollector`, headless/debugging flags preservation with `-profile`, `1500ms` SIGTERM wait, and retried temp profile cleanup.
  - Added `npm run firefox-bidi:e2e`, verified live against `/usr/bin/firefox` (`Mozilla Firefox 136.0`: navigate, snapshot, act, evaluate, network, bidirectional `FirefoxBiDi <-> FastHttp` HttpOnly cookie migration, `0` tracked/zombie PIDs, `0` leftover temp dirs) with graceful `status: "skipped"` exit `0` when Firefox is absent (`--require-firefox` exits `2`).
- **Out-of-Process `ExternalProcEngine` Reference Kit (`scripts/external-proc-template.mjs`, `scripts/external-proc-selfcheck.mjs`, `docs/external-proc-protocol.md`)**:
  - Added zero-dependency `cairn-ext-v1` template over both stdio NDJSON and Unix sockets, protocol specification, and `npm run external-proc:check` self-check validating dual transports, sanitized env isolation, socket cleanup, and `0` zombie PIDs.
- **Generic Pre-Flight Signal Cleanup & 32-Site Live-Web Bench v2 (`src/engine/fast-http-engine.ts`, `scripts/bench/live-web-bench.mjs`)**:
  - Eliminated false-positive Tier-2 escalations in `evaluateEscalationSignals()` (title/status-gated `just_a_moment`, URL-hostname-only `figma.com`, `<script>`/`<canvas>`-gated WebGL/Three.js, structural rich-text editor detection) and expanded generic empty SPA mount selectors (`#__nuxt`, `#svelte`, `#sveltekit`, `#___gatsby`, `#gatsby-focus-wrapper`, `<app-root>`).
  - Scaled `live-web-bench.mjs` to `32` public no-auth targets across `6` archetypes (`static-ssr`, `docs`, `dev-platform`, `registry`, `spa`, `status-page`), adding SSRF-validated `--url-file`, `--category`, `--compare-engines`, and `byCategory` JSON reporting.
- **Milestone 2 Full-Stack `1.1.0` Release Lockstep (`src/version.ts`, `package.json`, `package-lock.json`, `cairn-compat/package.json`, `assets/home.html`)**:
  - Synchronized `CAIRN_VERSION`, package manifests (`cairn` & `cairn-ego-compat`), `home.html`, engine `User-Agent` headers, and Linux `.deb` artifacts (`cairn_1.1.0_amd64.deb`, `cairn-ego-compat_1.1.0_amd64.deb`) to `1.1.0` with automated lockstep regression checks in `src/linux/assets.test.mjs`.

## 1.0.0 - 2026-12-04

- **Phase 6A — Pluggable `CairnEngine` SPI, Tier-0 `FastHttpDomEngine`, and Stateful Chrome Escalation (`src/engine/spi.ts`, `fast-http-engine.ts`, `chrome-cdp-engine.ts`, `escalation.ts`, `router.ts`)**:
  - Added the high-level `CairnEngine` SPI (`navigate`, `snapshot`, `act`, `network`, `dehydrate`, `hydrate`, `fork`, `inspectEscalation`) alongside `ChromeCdpEngine` (`sessionStateHydrate`) and Tier-0 zero-Chrome `FastHttpDomEngine` (streaming HTML/DOM, CSS visibility, inline JSON/RSC extraction, native `TaintBit` v1, monotonic `epoch` DOM-delta).
  - Implemented Pre-Flight routing, escalation sentinels, and the `PortableSessionBundle` hydration pipeline (`HttpOnly` cookies, pre-JS `localStorage`/`sessionStorage`, and native input draft replay) verified by `npm run bench:engine` and `npm run engine:e2e`.
- **Phase 6B — Process-Isolated `WorkerSpaEngine`, 2D Layout/Occlusion, and Out-of-Process `ExternalProcEngine` (`src/engine/worker-spa-engine.ts`, `worker-spa-runtime.ts`, `worker-spa-dom.ts`, `layout-2d.ts`, `external-proc-engine.ts`)**:
  - Built Tier-1 process-isolated `WorkerSpaEngine` (`child_process.fork` + `--max-old-space-size` + stripped env + `node:vm` realm + host SSRF/CookieJar proxy + deterministic `Quiescence`).
  - Added pure-TS 2D box/Stacking-Context AABB layout (`layout-2d.ts`: Flex/Grid/`getBoundingClientRect`, Latin/CJK char-width table, modal occlusion, hidden-text taint) and out-of-process NDJSON `ExternalProcEngine` (`cairn-ext-v1` over `stdio` & `unix` socket), verified by `npm run bench:spa` and `npm run worker-spa:e2e`.
- **Phase 6C — Speculative CoW `fork()`, `HostWriteBarrier`, `CausalApiTap`, and `RemoteCdpEngine` / `FirefoxBiDiEngine` (`src/engine/write-barrier.ts`, `causal-api-tap.ts`, `remote-cdp-engine.ts`, `firefox-bidi-engine.ts`, `ws-lite.ts`)**:
  - Added sub-5 ms pooled VM `WorkerSpaPage.fork()` paired with non-idempotent network `HostWriteBarrier` (`POST`/`PUT`/`PATCH`/`DELETE` capture, `discardFork` isolation, and `HttpOnly`-aware `commitWriteBarrierMutations` replay).
  - Added kernel-side `CausalApiTapRecorder` and SSRF-guarded browserless `distillApiPlaybook` / `executeDistilledPlaybook`, zero-dependency RFC 6455 `RemoteCdpEngine` (`/json/version` WS), W3C WebDriver BiDi `FirefoxBiDiEngine`, and `createQuadEngineRouter`, verified by `npm run bench:corpus` and `npm run phase6c:e2e`.
- **Milestone 1 Full-Stack `1.0.0` Release Lockstep (`src/version.ts`, `package.json`, `package-lock.json`, `cairn-compat/package.json`, `assets/home.html`, `skills/ego-browser/scripts/build-deb.sh`)**:
  - Synchronized `CAIRN_VERSION`, package manifests (`cairn` & `cairn-ego-compat`), `home.html`, and engine `User-Agent` strings (`FastHttp`, `WorkerSpa`, `ExternalProc`) to `1.0.0` with automated lockstep assertions in `src/linux/assets.test.mjs`.
  - Added `npm run bench:live` script in `package/cairn/package.json` and hardened `skills/ego-browser/scripts/build-deb.sh` with `dist/out/host.js` and `dist/out/worker-spa-runtime.js` build assertions.

## 0.5.1 - 2026-12-04

- **Fix Chrome 152 Native Three-Dot (`⋮`) Menu Crash (`src/linux/index.ts`, `src/linux/open.test.mjs`)**:
  - Root cause: `openLinuxWindow()` previously opened the primary `"Cairn"` window in an `ephemeral` off-the-record CDP `BrowserContext` under `--no-startup-window`, which triggered a deterministic `SIGSEGV` (`cr2=0x58`) in Chrome for Testing 152 when opening the native AppMenu, causing Cairn's crash supervisor to restart Chrome immediately.
  - `openLinuxWindow()` now opens `"Cairn"` in Chrome's default persistent `{ isolation: "shared" }` context (automatically migrating empty/home-only legacy ephemeral `"Cairn"` spaces and falling back cleanly when `EGO_POLICY_DENIED` disables shared isolation in `strict` mode), and propagates all 6 resolved themes (`isResolvedTheme`) instead of only `dark`/`light`.
- **Redesigned Cinema Top-Right Cairn Control Menu (`package/cairn/assets/home.html`, `src/linux/assets.test.mjs`)**:
  - Added a persistent top-right three-dot control trigger (`#app-menu-btn`, shortcut `M`) and glassmorphic popover (`#app-menu-popover`, `role="menu"`) across all 5 Command Deck views, housing the 7-mode Studio Theme orb strip, 3-tier Cognitive Budget switcher (`Lite 450` / `Balanced 1200` / `Pro 3000`), Workspace View switcher (`1`–`5`), Power Actions (`Command Palette`, copy MCP JSON, `cairn doctor`, active theme CLI), full keyboard roving focus (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Escape`), and WCAG `>= 4.5:1` contrast across all 6 themes.
- **Desktop & Runtime Window Icon Refresh (`skills/ego-browser/scripts/install-linux.sh`, `skills/ego-browser/scripts/build-deb.sh`, `package/cairn/assets/set-window-icon.py`)**:
  - `install-linux.sh` now installs all hicolor sizes (`scalable/apps/cairn.svg` + `128x128`, `256x256`, `512x512` PNGs) and refreshes `gtk-update-icon-cache` + `update-desktop-database` so user-level icons never shadow system icons with stale releases.
  - `build-deb.sh` now ships `DEBIAN/postinst` and `DEBIAN/postrm` maintainer scripts to refresh system hicolor icon and desktop caches automatically on install/upgrade/remove.
  - `set-window-icon.py` clamps `_NET_WM_ICON` payloads within X11's 16-bit 65,535-word (`262,140`-byte) request length cap (`cairn-128.png`) so runtime X11 window icons never fail silently.

## 0.5.0 - 2026-12-04

- **Flagship Brand Logo ("Luminous Obsidian Waystone")**:
  - Redesigned `package/cairn/assets/cairn.svg` and `docs/assets/cairn.svg` (byte-identical) as a sculpted 3-tier faceted obsidian-titanium monolith with optical rangefinder aura, luminous cyan-emerald plasma bridge, and zenith beacon diamond (`viewBox="0 0 512 512"`, zero external assets).
  - Generated 2x Lanczos supersampled transparent-corner RGBA icons (`cairn-128.png`, `cairn-256.png`, `cairn-512.png`) and updated `skills/ego-browser/scripts/build-deb.sh` to install full hicolor PNG + scalable SVG desktop/window icons.
- **6 Curated Studio Themes + Chrome MV3 Shell Sync (`src/linux/theme.ts`, `assets/chrome-theme*`, `src/run.ts`)**:
  - Expanded theme support from 2 basic modes to **6 curated WCAG >= 4.5:1 themes** (`dark` Obsidian, `light` Alabaster, `aurora` Aurora, `amber` Noir Gold, `crimson` Velvet Rose, `paper` Sandstone) plus `system` auto-follow.
  - Added 4 new bundled Chrome MV3 theme extensions (`chrome-theme-aurora`, `chrome-theme-amber`, `chrome-theme-crimson`, `chrome-theme-paper`) and upgraded `chrome-theme` + `chrome-theme-light` (`manifest version 2.0.0`) so tab strips, toolbars, and new-tab chrome stay synchronized with page themes via `cairn theme <mode>` or `#theme=<mode>`.
- **Cinema Command Deck Home UI/UX (`package/cairn/assets/home.html`)**:
  - Full visual and UX redesign guided by `ui-ux-pro-max`: volumetric atmospheric canvas, sculpted left navigation rail (`>=44px` hit targets, uniform `1.6px` stroke SVGs), Bento overview hero with live telemetry HUD and copyable CLI snippets, interactive 7-tool `#agent-os` Studio with animated `Lite / Balanced / Pro` cognitive budget gauge, dedicated `#themes` Studio featuring 7 live miniature Chrome-window preview cards, Zero-CDN SVG `#architecture` pipeline, `#security` policy matrix, `Cmd/Ctrl+K` Command Palette (`<dialog>` focus trap + `Escape` focus restore), and complete `prefers-reduced-motion` + WCAG `>= 4.5:1` (`>= 4.78:1` minimum across all 6 themes) compliance.
- **Glassmorphic Agent Telemetry HUD (`src/overlay-design.ts`)**:
  - Upgraded the in-page read-only telemetry pill and DOM highlight with frosted obsidian glass (`backdrop-filter: blur(14px) saturate(140%)`), semantic 4-state luminous indicators (`#64D2FF` planning, `#34D399` acting, `#F5B041` blocked), light-mode porcelain glass inversion, and reduced-motion support without polluting host `:root` variables.

## 0.4.0 - 2026-12-04

- **Agent-OS Cognitive Super-Browser (`package/cairn/src/agent-os/`)**:
  - `page.sense({ profile: "lite" | "balanced" | "pro", autoDismiss })`: deterministic sub-50ms page archetype classification, obstacle detection, form schema extraction, live API discovery, hidden prompt-injection scanning with boundary escaping, human-gate detection (clean handoff, never bypasses), and tier-adaptive compact digests (`<= 450` tokens in `lite` profile).
  - `page.discoverApis()` / `page.queryApi()`: automatic XHR/fetch/GraphQL JSON schema inference, analytics noise filtering, field projection, and defensive secret stripping.
  - `page.extract({ mode, fields, paginate, maxItems, maxTokens })`: deterministic API-first -> JSON-LD -> Table -> Repeating-Card -> Clean Article Markdown extractor with built-in multi-page auto-pagination and deduplication in one call.
  - `page.actIntent()`, `page.smartFill()`, and `page.dismissObstacles()`: natural intent target scoring with ambiguity safety gate, safe non-destructive obstacle shield (strictly refusing payment/delete/auth/CAPTCHA dialogs), semantic form auto-mapping with credential redaction and validation error reporting, and transactional post-condition verification.
  - `task.playbook()` / `page.runPlaybook()`: parameterized zero-turn deterministic Playbook compiler, `0o600` atomic store, built-in playbooks, and self-healing runner preserving `{{cred:...}}` host-side secret resolution.
  - `task.parallel({ urls, mode, maxConcurrency, maxTokens })`: single-call multi-page parallel fan-out with strict `http`/`https` scheme validation, bounded concurrency, and guaranteed tab cleanup.
  - `page.diagnose()`: per-space action history ring buffer, stuck-loop detection, human-gate handoff recommendations, and concrete next-call recovery plans.
- **MCP Super-Surface (17 tools)**: adds `sense`, `extract`, `playbook`, `parallel`, and `diagnose`, plus backward-compatible enhancements to `act`, `fill_form`, and `network`, maintaining `assertSafeToolSurface` and `CAIRN_MCP_READONLY=1` read-only enforcement.
- **Same-Space RWLock Priority Scheduler (`src/linux/host.ts`)**: concurrent read-only operations inside one task space (`EGO_SPACE_READ_CONCURRENCY`, default 6), exclusive write serialization, and `interactive > normal > bulk` priority with aging.
- **CLI E2E Parity & Benchmarks**: `cairn nodejs --sdk-path <bundle>` and `-e`/`--eval` support in `src/run.ts`; upgraded Agent-OS telemetry view in `assets/home.html`; deterministic 6-scenario `npm run bench:agent` and `npm run agent-os:e2e` suites.

## 0.3.0 - 2026-12-04

- Action receipts carry DOM-delta diffs: `diff:true` (or `CAIRN_ACTION_DIFF=1`)
  attaches `{diff,diffText}` to high-level action receipts, so an agent can see
  what an action changed (for example a captured `alert`) without a second
  snapshot.
- `page.batch(steps)` runs an ordered action pipeline in one call and returns
  `{total,completed,results}`; a failing step stops the pipeline at that step.
- `page.snapshot({budgetKb})` accepts a budget in kilobytes and maps it to a
  token budget (KB × 250, clamped to 200–32000); an explicit `maxTokens` still
  wins.
- `page.waitForNetworkResponse(pattern, options?)` waits for a matching
  XHR/fetch response and returns its metadata and body, for network-first
  extraction of JSON APIs.
- Parallel reads across task spaces: independent `Page` reads can run
  concurrently; the Skill guide documents the pattern.
- `page.prewarm()` warms a page before acting — a viewport snapshot plus a short
  settle — and resolves `{warmed, ms, contentLength}` instead of throwing.
- Cross-process workspace locks: `workspaceLock()`, `workspaceRenew()`,
  `workspaceUnlock()` and `workspaceLocks()` provide name-keyed locks with TTL,
  `waitMs` polling, stale-holder reclaim and a `fence` counter. A waiting
  acquire runs on its own queue lane, so a peer's release or renew is not
  blocked behind the wait. SDK-only, so the MCP surface stays at 12 tools.
- This release line also ships the 0.2.6 layered graphite theme (dark
  `#18181A/#222224/#2C2C2E`) with semantic borders, info color `#64D2FF` and
  state chips.
- Documentation: README, Skill guide, `docs/mcp.md` and `AGENTS.md` describe the
  new APIs.

## 0.2.6 - 2026-12-04

- Persist the page theme across shell restarts: the bundled home page now
  prefers `?theme=light|dark` over localStorage and system, rewrites the query
  to the resolved value 200 ms after a click, and seeds localStorage from a
  valid query. A fast Chrome restart therefore no longer falls back to the
  system palette when the `file://` localStorage write has not reached disk.
- `cairn open` adds `theme=<resolved>` to the home URL alongside the telemetry
  parameters, the host stages that URL into every home tab before a theme
  restart, and the crash-recovery store accepts the bundled `home.html` file
  URL (with its query) while still rejecting other `file:` URLs.
- Layered graphite theme: dark `#18181A/#222224/#2C2C2E` with semantic borders, info color `#64D2FF`, and card hover `rgba(255,255,255,.15)` to avoid rainbow.
- Semantic borders: cards use `--border` only; nav active tint `15% accent`; buttons `.btn-primary/.btn-secondary/.btn-danger/.btn-success`.
- State chips: `.chip-success/.chip-warn/.chip-danger/.chip-info` for `Host ready` and similar.
- Light muted `#6E6E73` (contrast 4.65:1 vs `#F5F5F7`).
- Chrome shell follows page light/dark (both themes synced).

## 0.2.4 - 2026-12-04

- Fix theme switching when the host process environment carries a one-launch
  override: a restart now loads the shell the host just resolved instead of
  re-parsing `CAIRN_THEME`/`EGO_THEME` from the process env, so clicking Light
  no longer relaunches the dark extension. The restart child env drops both
  variables, and `currentShell` only advances after a successful restart.
- Bump to 0.2.4.

## 0.2.3 - 2026-12-04

- Fix shell theme switching: the preference order is now explicit (`CAIRN_THEME`
  > `theme.json` > system), only the exact local `home.html#theme=...` fragment
  > can request a restart, and a request that resolves to the running shell does
  > not restart Chrome. Requests made during recovery are replayed instead of
  > being dropped, and the home page clears the fragment after the host sees it
  > so reloads and later navigations cannot replay the switch. `CAIRN_THEME`
  > launches also seed the home page, so a forced dark/light screenshot shows a
  > matching cockpit instead of the system choice. `system` now falls back to the
  > GTK theme name when GNOME has no `color-scheme` key, so the shell matches the
  > light/dark value Chrome reports to the page.
- Enlarge the cockpit typography: 15 px body text at 1.55 line-height, 34 px
  titles, 16 px card titles, 20 px section titles, 13 px telemetry, 12 px
  labels and 44 px command input, with 36 px theme buttons for easier clicking.
- Bump to 0.2.3.

## 0.2.2 - 2026-12-04

- Sync the Chrome tab strip and toolbar with the page theme: a bundled light
  MV3 theme (`chrome-theme-light`) joins the dark one, and the host picks the
  directory from `theme.json` (`system` follows the GNOME color-scheme and
  defaults to dark).
- Clicking System/Light/Dark on the home page writes the preference and
  restarts Chrome into the matching shell through the recovery path, so the
  host and spaces stay alive without touching the crash counter or the
  restart circuit breaker. `CAIRN_THEME_SWITCH=0` keeps the switch page-only.
- Add `cairn theme [system|light|dark]`; `CAIRN_THEME` overrides the stored
  mode for one launch so screenshots can capture both shells.

## 0.2.1 - 2026-12-04

- Add a System/Light/Dark theme switch to the cockpit home page. The choice is
  stored in `localStorage`, the first frame follows `prefers-color-scheme` with
  no flash, System mode tracks OS changes live, and the rail segmented control
  supports arrow keys and a 300 ms crossfade that respects reduced motion.
- Restyle both palettes on the Neon token set (dark `#0A0A0C`, light
  `#F5F5F7`), with glass blur, a 40 px grid, accent focus rings and monospace
  telemetry; the bundled Chrome theme matches the new dark frame colours.
- Drop the `?theme=` query override: the host no longer appends `theme=dark`
  and the Runtime panel reports the resolved theme instead.

## 0.2.0 - 2026-12-04

- Expand the MCP server to 12 browser tools, including the `auth_state` tool and
  `isolation`, `quota` and `profile` parameters.
- Observe page network traffic (`Page.network()` / `Page.responseBody()`), recurse
  into OOPIF and same-process iframes during snapshots, compress text-heavy lists,
  tables and definition lists into semantic lines, and add diff snapshots.
- Recover crash state; add per-space isolation, quotas and per-account locks;
  enforce the action policy, encrypted credentials and taint tracking; export and
  import authenticated state.
- Make Cairn an independent project: `CAIRN_*` is the primary environment prefix
  (`EGO_*` keeps working through an alias layer), and `ego-browser` moves to the
  separate `cairn-ego-compat` compatibility package.
- Ship a full-width cockpit home page with four-view navigation, a Chrome theme
  extension, the Neon icon and `_NET_WM_ICON` window icons.
- Add `cairn --version` (`-v` and `version` also work) and print `cairn 0.2.0`.
- Document the default security policy, credentials, isolation and audit in
  SECURITY.md; add the MCP reference in `docs/mcp.md`, the install, upgrade,
  rollback and signing guide in `docs/release.md`, and a Chinese README
  (`README.zh-CN.md`).

## 0.1.0 — 2026-12-03

- Rename the project to **Cairn**; the GitHub repository is now
  `tomato991/cairn-browser` (formerly `tomato991/ego-lite-linux`, URLs
  redirect).
- Add the `cairn` command as the primary CLI; `ego-browser` remains a
  compatible alias for every subcommand.
- Ship a new stacked-stone Cairn icon (`docs/assets/cairn.svg`) and a `Cairn`
  desktop entry that runs `cairn open %u`.
- The `.deb` is now `cairn` `0.1.0` and installs `/usr/bin/cairn`; set
  `CAIRN_DEB_COMPAT_ALIAS=1` to add `/usr/bin/ego-browser`.
- MCP `serverInfo.name` is `cairn`; README examples use `cairn mcp`.
- Kept unchanged: `globalThis.ego`, the 16 helper methods, the
  `role "name" [ref=N]` snapshot format, the `EGO_*` environment variables and
  the upstream CitroLabs attribution.

## 2.2.1-linux.3 — 2026-12-03

- Add structured locator fingerprints (`role`, name, landmark path, id/testid)
  with unique-only stale-ref self-healing; ambiguous matches return candidates
  instead of guessing.
- Recurse into out-of-process iframes (OOPIF) during snapshots, including nested
  frames; child refs carry their `frameId`.
- Compress text-only table rows, list items and definition lists into semantic
  lines; full table snapshots drop about 61% of tokens with refs preserved and
  legacy output unchanged.
- Add Chrome version policy (supported majors 140–170) and `ego-browser doctor`
  with `--json` and `--strict`.
- Add encrypted auth-state export/import (cookies, localStorage,
  sessionStorage, AES-GCM, `0600`).
- Add a minimal read-only agent overlay (`page.overlay()` / `page.clearOverlay()`).
- Add set-of-marks screenshot annotations (`screenshot({ marks: true })`).
- Fix per-profile cleanup and per-instance recovery after the host restarts.

## 2.2.1-linux.2

- Add snapshot modes (`full`, `interactive`, `text`), viewport-first capture and
  `maxTokens` with an explicit truncation notice.
- Add diff snapshots and stable page refs; navigation falls back to a full
  snapshot.
- Add settle detection, actionability checks and structured stale-ref reasons.
- Add network observation (`page.network()`, `page.responseBody()`) with query
  and header redaction.
- Add a dependency-free MCP stdio server with 11 browser tools.
- Add a crash supervisor: `kill -9` recovery for Chrome and the host restores
  spaces, tabs and active tab, and reports old refs as stale.
- Add isolation modes (shared, ephemeral, process-per-profile) with per-space
  queues, quotas, account locks and encrypted cookie bundles.
- Add the host-side policy engine: origin and action classes, confirm flow,
  credential references and taint tracking.
- Add the fixture benchmark harness with token and latency baselines.
- Security: default-deny for downloads, uploads, dialogs and permissions; JSONL
  audit log; private download directories.

## 2.2.1-linux.1

- First packaged Linux release: a persistent host that owns Chrome over
  `--remote-debugging-pipe`, task spaces, disabled-by-default headless mode,
  proxy detection, AX-tree snapshots and the `ego-browser` CLI
  (`nodejs`, `open`, `stop`, `skill`, `status`).
- Add `install-linux.sh`, the `.deb` builder and the desktop entry.
