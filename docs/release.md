# Release and installation

## Artifacts

- `cairn_1.8.0_amd64.deb` — main package; installs `/usr/bin/cairn`, `/opt/cairn` (bundled Node 22 runtime, harness build, and 6 Chrome MV3 themes), the `Cairn` desktop entry, multi-resolution SVG/PNG icons, and `postinst`/`postrm` hicolor icon-cache hooks.
- `cairn-ego-compat_1.8.0_amd64.deb` — opt-in legacy shim (not built by default); installs `/usr/bin/ego-browser` and depends on `cairn (= 1.8.0)` when built locally with `CAIRN_DEB_BUILD_COMPAT=1`.
- Built by `skills/ego-browser/scripts/build-deb.sh` (emits only `cairn_<version>_amd64.deb` by default; set `CAIRN_DEB_BUILD_COMPAT=1` to also emit `cairn-ego-compat_<version>_amd64.deb`). Verify tagged release downloads with `SHA256SUMS` (`sha256sum --ignore-missing -c SHA256SUMS`), or record the SHA256 when building locally.

## Requirements

- Linux x86_64. The `.deb` bundles its own Node 22 runtime, so no system Node is required; installing from a checkout needs Node.js 22+.
- Chrome or Chromium, major version 140–170 (the range `cairn doctor` enforces; tested with Chrome 158). `CAIRN_CHROME_BIN` selects the binary, and `CAIRN_CHROME_MIN_VERSION` / `CAIRN_CHROME_MAX_VERSION` adjust the range.
- Run `cairn doctor` after installation.

## Install

```bash
sudo dpkg -i cairn_1.8.0_amd64.deb
cairn doctor
```

If an existing workflow still requires the legacy `ego-browser` command name, build the opt-in compat package locally with `CAIRN_DEB_BUILD_COMPAT=1 sh skills/ego-browser/scripts/build-deb.sh` and install `cairn-ego-compat_1.8.0_amd64.deb`.

If dependencies are missing: `sudo apt-get -f install`.

## Upgrade

- Stop the host first: `cairn stop`.
- Install the newer deb over the old one; state and profiles are preserved.
- Host state, audit logs and credentials live under the per-user XDG cache and state directories; browser profiles live under the data directory (`XDG_DATA_HOME`, default `~/.local/share`). They are kept unless explicitly removed.
- Verify with `cairn doctor` and a smoke test (`node scripts/linux-smoke.mjs` from `package/cairn`).

## Uninstall

```bash
cairn stop
sudo dpkg -r cairn-ego-compat   # if installed
sudo dpkg -r cairn
```

- Remove user data only if intended: profiles, cookie/storage bundles, credentials and audit logs.
- `dpkg -P` removes package files but never user data.

## Rollback

- Keep the previous `.deb`; reinstall it with `dpkg -i`.
- Compatibility contract: `globalThis.ego` and the 16 helper methods / snapshot format remain stable across `0.x` and `1.x` (the legacy `ego-browser` shim is opt-in via `CAIRN_DEB_BUILD_COMPAT=1`); experimental features are listed under the `v1.8.0` stability contract in the README.

## Signing and repositories

- 1.8.0 artifacts are plain `.deb` files and are **not signed**; there is no apt repository for Cairn yet.
- Before publishing one, sign `Release` with a project key (e.g. `gpg --detach-sign`) and publish `Release.gpg`/`InRelease`; document the key fingerprint.
- Do not enable third-party repositories without verifying the fingerprint.

## Release checklist

1. From `package/cairn`: `npm test`, `npm run style:check`, `npm run bench -- --only tokens`.
2. Build the harness and `.deb` from a clean tree (set `CAIRN_DEB_BUILD_COMPAT=1` if building the opt-in legacy compat shim).
3. Run `cairn doctor` and `node scripts/linux-smoke.mjs` on a fresh profile.
4. Record SHA256 for released artifacts.
5. Tag `vX.Y.Z`, update `CHANGELOG.md` and publish notes with breaking changes and security fixes.
6. Verify install, upgrade and uninstall paths on a clean machine/container.
