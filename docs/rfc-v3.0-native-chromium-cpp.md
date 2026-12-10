# RFC: Cairn v3.0 — Native C++ Chromium Overlay (`cairn-chrome`) Migration

- **SemVer Target**: `3.0.0` (migrating off Electron `2.5.0` baseline `3a3d749`)
- **Date**: `2026-12-10`
- **Branch**: `feat/v3.0-native-chromium-cpp`
- **Status**: `VERIFIED` (Slices 0–6 verified; zero-Electron `cairn-browser-v3.0.0-verified.deb` built & verified)
- **Methodology**: Poteto-Mode (`Plan -> Stack -> Verify`, Riskiest-Unknown-First `<=3`-file Micro-PR slicing)

### Verification Evidence Summary (2026-12-10)
- **Slice 0 (Live Google Sign-In Gate)**: `PASSED` — `navigator.webdriver === false`, live interactive `accounts.google.com` sign-in succeeded on `159.0.8154.58`.
- **Slices 1–4 (C++ Overlay & Runtime)**: `PASSED` — ASan+UBSan C++ unit tests passed, headed Xvfb zero-crash pass (`CairnSpaceSidebarView`, `CairnAgentHost`, `CairnAuthFirewall`), live Chromium `159.0.8154.58` E2E passed (`cairn-chromium-e2e.test.mjs`).
- **Slice 5 (Default Cutover & SemVer Lockstep)**: `VERIFIED` — `resolveCdpBackend` defaults to `"chromium"` when `cairn-chrome` is present while preserving `CAIRN_BACKEND=electron` 1-release escape hatch; SemVer `3.0.0` locked across stack.
- **Slice 6 (1:1 Visual & Functional Parity — `SOP-LINT-01`)**: `VERIFIED` — Native C++ `ToolbarView` controls (`CairnLeadingToolbarControls`: Waystone Home + `● Default SHARED ▾` Space Pill; `CairnTrailingToolbarControls`: `● HandOff` Pill + Space Sidebar Toggle + 3D Studio + Extensions/Plugins Puzzle + live radial-gradient Theme Orb + single crisp Cairn `⋮` App Menu with redundant native `⋮` hidden), collapsible `CairnSpaceSidebarView` (`expanded_ = false` default), 6-Theme Cinema palette with `<profile>/cairn_theme.json` + open `home.html` sync, `ThemeInstalledInfoBarDelegate` suppression for Cairn themes, third-party Chrome Web Store / unpacked MV3 extensions unblocked (`--disable-extensions-except` removed for `cairn-chrome`), and offline 3D Studio (`studio/3d-studio.{html,js,css}`) bundled into zero-Electron `.deb`.
  - **C++ & Node Tests**: 3 standalone ASan+UBSan C++ suites PASS (`cairn_theme_palette_unittest`, `cairn_spaces_store_unittest`, `cairn_auth_firewall_unittest`); live Chromium `159.0.8154.58` E2E `24/24 PASS (0 skipped)`; full 7-file Linux suite `130/130 PASS`; simultaneous load of third-party MV3 extension alongside `chrome-theme-paper` confirmed in `Default/Preferences`.
  - **Visual QA**: Blind screenshot audit on `probe_final_s6_paper.png` (`Sandstone`) and `probe_final_s6_dark.png` (`Obsidian`) returned `PASS` (balanced `SHARED ▾` spacing, single crisp `⋮` menu, Extensions puzzle icon aligned, zero infobars, flush left rail, `v3.0.0` + `159.0.8154.58`).
  - **Verified `.deb` Artifact**: `cairn-browser-v3.0.0-verified.deb` — `201 MiB` (`210,372,432` bytes), `Installed-Size: 639380` KiB (`~624.4 MiB`, self-contained Chromium `159.0.8154.58` `466M` + Node.js `103M`), `ELECTRON_ENTRIES=0`, `CHROME_BINARY=1`, `STUDIO_ASSETS=3`, `THEME_DIRS=6`, `HOME_HTML=1`, `ICONS=4`, `StartupWMClass=cairn-chrome`, isolated `cwd=/` smoke check `cairn 3.0.0` / `Chromium 159.0.8154.58` PASS.

---

## 1. Problem Statement & Root Cause

In Cairn `v2.5.0`, the desktop shell (`package/cairn-shell`, 7,500 LOC) runs on Electron (`BaseWindow + WebContentsView`) while the core runtime (`package/cairn/src/linux/launcher.ts`) attaches via `--remote-debugging-pipe`. Passing `--remote-debugging-pipe` activates Chromium's `RuntimeEnabledFeatures::AutomationControlledEnabled()` (`navigator.webdriver === true`), causing `accounts.google.com` BotGuard heuristics to reject sign-in with `/v3/signin/rejected` (`"This browser or app may not be secure"`).

Bundling Google Chrome binaries inside Cairn installers is legally prohibited by Google Chrome's EULA. Migrating to CEF (`chrome_runtime`) is also rejected because CEF carries embedded-framework fingerprints and lags upstream Chromium BotGuard/DBSC/FIDO2 security updates.

## 2. Locked Architecture Decisions (Approved 2026-12-10)

1. **Option A — Thin C++ Chromium Overlay (`cairn-chromium/`) + Preserve `package/cairn` Engine**:
   - Replace `package/cairn-shell` (Electron) with a self-compiled native Linux Chromium binary (`cairn-chrome`) built from official Chromium Stable release tarballs (`chromium-159.0.8154.58-lite.tar.xz`) layered with a minimal `cairn-chromium/` C++ patch overlay (~8–12 files).
   - Replace `--remote-debugging-pipe` with an in-process C++ `cairn::CairnAgentHost` (`content::DevToolsAgentHostClient` + `net::UnixDomainSocket` at `$XDG_RUNTIME_DIR/cairn-cdp.sock`, `0600`, `flock` stale-socket cleanup). Zero external debugging switches; `navigator.webdriver === false`.
   - Enforce a C++ kernel-level Auth/Cookie Firewall inside `CairnAgentHost::DispatchProtocolMessage` blocking `Network.getAllCookies`, `Storage.getCookies`, `Network.getCookies`, and `Page.addScriptToEvaluateOnNewDocument` on `accounts.google.com` (`-32000 CAIRN_FIREWALL_DENIED`), and suppress the missing-API-key infobar.
   - Preserve `package/cairn` (1,593 passing unit/integration tests, Agent-OS, MCP, Playbooks) by swapping only the Linux CDP transport & launcher adapters (`CAIRN_BACKEND=chromium`, retaining `CAIRN_BACKEND=electron` escape hatch until Slice 5 cutover).
2. **Spaces Cookie Isolation**: Single `Profile` + Chromium `TabGroupModel` (shared Google sign-in across Spaces, instant switching, minimal RAM footprint).
3. **Target Milestone & Runtime**: Latest Chromium Stable Release Tarball (`159.0.8154.58`), targeting interactive Linux X11 desktop (`use_ozone = true`, `ozone_platform_x11 = true`).
4. **Build/Runtime Hardware Split**:
   - Heavy C++ compilation on remote build server `192.168.0.63:/public/cairn-build` (`20 cores / 31 GiB RAM + 15 GiB swap / 267 GiB free`) inside an isolated Docker build container (`symbol_level=0`, `use_thin_lto=false`, `concurrent_links=2`, `ccache`).
   - Stripped runtime bundle (~380 MiB) synced to local host for interactive X11 verification and `.deb` packaging.

## 3. Quantitative Acceptance Redlines & Micro-PR Stack

| Slice | Scope (`<=3` files) | Falsifiable Exit Predicate | Rollback |
| :--- | :--- | :--- | :--- |
| **Slice 0** | Zero-patch `159.0.8154.58` build spike (`0` repo files) | `navigator.webdriver === false` AND live interactive `accounts.google.com` -> Gmail / Gemini / Cloud Console login succeeds on `DISPLAY=:1` and persists across restart | `rm -rf /public/cairn-build` |
| **Slice 1** | `cairn_agent_host.{h,cc}`, `chrome_browser_main_extra_parts_cairn.cc` | Zero `--remote-debugging-*` flags; Unix socket executes `Target.getTargets`, `Page.navigate`, `Runtime.evaluate` while Google login still succeeds | `quilt pop -a` |
| **Slice 2** | `cairn_agent_host.cc`, `google_api_keys_infobar_delegate.cc` | `Network.getAllCookies` on `accounts.google.com` returns `-32000 CAIRN_FIREWALL_DENIED`; non-auth DOM/AX commands succeed; zero missing-key infobar | `quilt pop` |
| **Slice 3** | `package/cairn/src/linux/{unix-cdp-transport,launcher,bridge}.ts` | `1593/1593` `package/cairn` tests pass; `CAIRN_BACKEND=chromium` passes E2E `open`/`snapshot`/`click` | Unset `CAIRN_BACKEND` |
| **Slice 4** | `cairn_space_sidebar_view.{h,cc}`, `browser_view.cc` | Spaces persist in `cairn_spaces.json`, sync with `TabGroupModel`, preserve X11 focus & `_NET_WM_ICON` | `quilt pop` |
| **Slice 5** | `launcher.ts`, `cairn-chromium-e2e.test.mjs`, `.deb` packaging | Default `cairn-chrome`, zero Electron binaries in `.deb`, `cwd=/` zero-arg launch passes, SemVer `3.0.0` lockstep, `unslop_scan.py` clean | `CAIRN_BACKEND=electron` |
| **Slice 6** | `cairn_theme_palette.{h,cc}`, `cairn_toolbar_controls.{h,cc}`, `0002..0004` patches, `launcher.ts`/`host.ts`/`build-deb.sh` | 6-Theme Cinema live switching + zero infobars, native C++ Header + single Cairn `⋮` menu + collapsible Space rail, third-party MV3 extensions unblocked + offline 3D Studio bundled (`ELECTRON_ENTRIES=0`) | Revert `0004` & `launcher.ts` |

## 4. Timeout & Safety Circuit Breakers

- Slice 0 tarball download timeout: `15 min`; cold `autoninja chrome` build timeout: `4 h` with `nice -n 19` so concurrent RTX 3080 GPU video tasks on `192.168.0.63` never OOM or starve.
- Any failure of Slice 0 live `accounts.google.com` verification immediately halts Slices 1–5 before business code is written, triggering forensic BotGuard/signal diagnosis.
