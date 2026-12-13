#!/bin/sh
# Build the self-contained Cairn Linux .deb for the CLI and desktop entry.
#
#   sh skills/cairn-browser/scripts/build-deb.sh
#   CAIRN_DEB_VERSION=0.2.3 sh skills/cairn-browser/scripts/build-deb.sh
#
# By default the package version comes from package/cairn/package.json, and
# only the primary package is written:
#   cairn_<version>_amd64.deb              installs /usr/bin/cairn
#
# Requires Node.js 22+ with npm, python3, and dpkg-deb (plus curl, unzip, and
# sha256sum when downloading Chromium into the cache).
# By default the package bundles Node.js 22 and Cairn Native Shell (Castlabs
# Electron) under /opt/cairn, so the target needs neither system Node.js nor a
# host Chrome/Chromium browser for desktop windows.
#
# Node.js bundling options (env):
#   CAIRN_BUNDLE_NODE_STRIP=1|0        strip unneeded symbols from staged node (1)
#
# Cairn Native Shell options (env):
#   CAIRN_BUNDLE_SHELL=1|0             1 (default) bundles Castlabs Electron +
#                                      cairn-shell under /opt/cairn/shell; 0 skips
#   CAIRN_SHELL_ELECTRON_DIR=<dir>     Castlabs Electron runtime directory
#                                      (default ~/.cache/cairn/electron-shell/v45.5.0+wvcus)
#   CAIRN_BUNDLE_SHELL_STRIP=1|0       strip unneeded symbols from staged electron (1)
#   CAIRN_BUNDLE_SHELL_TRIM_LOCALES=1|0  keep en-US/en-GB/zh-CN/zh-TW/ja/ko (1)
#
# Chromium bundling options (env / CLI):
#   --chromium-bundle <dir>            sets CAIRN_BUNDLE_SHELL=0 and stages only
#                                      the allowlisted cairn-chrome runtime
#   CAIRN_BUNDLE_CHROME=1|0|<dir>      defaults to 0 when CAIRN_BUNDLE_SHELL=1,
#                                      or 1 when CAIRN_BUNDLE_SHELL=0; 1/auto
#                                      bundles r1194; 0 skips Chromium; <dir>
#                                      bundles local browser dir
#   CAIRN_BUNDLE_CHROME_TRIM_LOCALES=1|0  keep en-US/en-GB/zh-CN/zh-TW/ja/ko (1)
#   CAIRN_BUNDLE_CHROME_STRIP=1|0      strip unneeded symbols from staged chrome (1)
#   CAIRN_CHROMIUM_REV / CAIRN_CHROMIUM_VERSION / CAIRN_CHROMIUM_SHA256
#   CAIRN_CHROMIUM_URL / CAIRN_CHROMIUM_CACHE_DIR
#   CAIRN_ALLOW_BUNDLED_CFT=0|1        refuse Chrome for Testing unless 1
#   CAIRN_DEB_ZLEVEL=3                 xz compression level when bundling shell/Chromium

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/../../.." && pwd)
PKG_DIR="$REPO_DIR/package/cairn"
SHELL_DIR="$REPO_DIR/package/cairn-shell"
NODE_SRC=${CAIRN_NODE_SRC:-${EGO_NODE_SRC:-$HOME/.local/node22}}
NODE_BIN=${CAIRN_NODE_BIN:-${EGO_NODE_BIN:-$NODE_SRC/bin/node}}
NODE_STRIP=${CAIRN_BUNDLE_NODE_STRIP:-1}
PACKAGE_JSON="$PKG_DIR/package.json"
BUNDLE_SHELL=${CAIRN_BUNDLE_SHELL:-1}
SHELL_ELECTRON_DIR=${CAIRN_SHELL_ELECTRON_DIR:-$HOME/.cache/cairn/electron-shell/v45.5.0+wvcus}
SHELL_STRIP=${CAIRN_BUNDLE_SHELL_STRIP:-1}
SHELL_TRIM_LOCALES=${CAIRN_BUNDLE_SHELL_TRIM_LOCALES:-1}
if [ "$BUNDLE_SHELL" = "1" ]; then
	BUNDLE_CHROME=${CAIRN_BUNDLE_CHROME:-${EGO_BUNDLE_CHROME:-0}}
else
	BUNDLE_CHROME=${CAIRN_BUNDLE_CHROME:-${EGO_BUNDLE_CHROME:-1}}
fi
CLI_CHROMIUM_BUNDLE=
CHROMIUM_ALLOWLIST_ONLY=${CAIRN_CHROMIUM_ALLOWLIST_ONLY:-0}
while [ "$#" -gt 0 ]; do
	case "$1" in
	--chromium-bundle)
		[ "$#" -ge 2 ] || {
			printf '%s\n' "error: --chromium-bundle requires <dir>" >&2
			exit 1
		}
		CLI_CHROMIUM_BUNDLE=$2
		shift 2
		;;
	--chromium-bundle=*)
		CLI_CHROMIUM_BUNDLE=${1#--chromium-bundle=}
		[ -n "$CLI_CHROMIUM_BUNDLE" ] || {
			printf '%s\n' "error: --chromium-bundle requires <dir>" >&2
			exit 1
		}
		shift
		;;
	-h | --help)
		printf '%s\n' "Usage: build-deb.sh [--chromium-bundle <dir>]"
		exit 0
		;;
	*)
		printf '%s\n' "error: unknown argument: $1" >&2
		exit 1
		;;
	esac
done
if [ -n "$CLI_CHROMIUM_BUNDLE" ]; then
	BUNDLE_SHELL=0
	BUNDLE_CHROME=$CLI_CHROMIUM_BUNDLE
	CHROMIUM_ALLOWLIST_ONLY=1
fi
CHROMIUM_REV=${CAIRN_CHROMIUM_REV:-1194}
CHROMIUM_VERSION=${CAIRN_CHROMIUM_VERSION:-141.0.7390.37}
CHROMIUM_SHA256=${CAIRN_CHROMIUM_SHA256:-5ad70cf662e7090354edbe84e1a01ac531fd217f37f5001f0d2efbe0d152b396}
CHROMIUM_CACHE_DIR=${CAIRN_CHROMIUM_CACHE_DIR:-$HOME/.cache/cairn/chromium-${CHROMIUM_REV}}
CHROMIUM_TRIM_LOCALES=${CAIRN_BUNDLE_CHROME_TRIM_LOCALES:-1}
CHROMIUM_STRIP=${CAIRN_BUNDLE_CHROME_STRIP:-1}
ALLOW_BUNDLED_CFT=${CAIRN_ALLOW_BUNDLED_CFT:-0}
DEB_ZLEVEL=${CAIRN_DEB_ZLEVEL:-3}
ICON_SVG="$REPO_DIR/docs/assets/cairn.svg"
ASSETS_DIR="$REPO_DIR/package/cairn/assets"
WORK=
CACHE_TMP=

cleanup() {
	if [ -n "$WORK" ]; then
		rm -rf "$WORK"
	fi
	if [ -n "$CACHE_TMP" ]; then
		rm -rf "$CACHE_TMP"
	fi
}
trap cleanup EXIT INT TERM

log() {
	printf '%s\n' "$*" >&2
}

die() {
	log "error: $*"
	exit 1
}

trim_locales_dir() {
	locales_dir=$1
	[ -d "$locales_dir" ] || return 0
	for locale_file in "$locales_dir"/*.pak "$locales_dir"/*.pak.info; do
		[ -e "$locale_file" ] || continue
		case "$(basename "$locale_file")" in
		en-US.pak | en-US.pak.info | en-GB.pak | en-GB.pak.info | zh-CN.pak | zh-CN.pak.info | zh-TW.pak | zh-TW.pak.info | ja.pak | ja.pak.info | ko.pak | ko.pak.info)
			;;
		*)
			rm -f "$locale_file"
			;;
		esac
	done
}

download_chromium() {
	zip_dest=$1
	if [ -n "${CAIRN_CHROMIUM_URL:-}" ]; then
		log "Downloading Chromium from CAIRN_CHROMIUM_URL ..."
		curl -fSL --retry 3 "$CAIRN_CHROMIUM_URL" -o "$zip_dest" ||
			die "failed to download Chromium from $CAIRN_CHROMIUM_URL"
		return 0
	fi
	npmmirror_url="https://registry.npmmirror.com/-/binary/playwright/builds/chromium/${CHROMIUM_REV}/chromium-linux.zip"
	playwright_url="https://cdn.playwright.dev/builds/chromium/${CHROMIUM_REV}/chromium-linux.zip"
	log "Downloading Chromium r${CHROMIUM_REV} from npmmirror ..."
	if curl -fSL --retry 3 "$npmmirror_url" -o "$zip_dest"; then
		return 0
	fi
	rm -f "$zip_dest"
	log "Retrying npmmirror download with --noproxy '*' ..."
	if curl -fSL --retry 3 --noproxy '*' "$npmmirror_url" -o "$zip_dest"; then
		return 0
	fi
	rm -f "$zip_dest"
	log "Downloading Chromium r${CHROMIUM_REV} from cdn.playwright.dev ..."
	if curl -fSL --retry 3 "$playwright_url" -o "$zip_dest"; then
		return 0
	fi
	rm -f "$zip_dest"
	die "failed to download Chromium r${CHROMIUM_REV} from npmmirror and cdn.playwright.dev"
}

ensure_cached_chromium() {
	cache_chrome_dir="$CHROMIUM_CACHE_DIR/chrome-linux"
	if [ -x "$cache_chrome_dir/chrome" ]; then
		return 0
	fi
	if [ "$CHROMIUM_REV" != "1194" ] && [ -z "${CAIRN_CHROMIUM_SHA256:-}" ]; then
		die "CAIRN_CHROMIUM_SHA256 is required when CAIRN_CHROMIUM_REV != 1194 (or set CAIRN_CHROMIUM_SHA256=skip)"
	fi
	command -v curl >/dev/null 2>&1 || die "curl is required to download Chromium"
	command -v unzip >/dev/null 2>&1 || die "unzip is required to extract Chromium"
	if [ "$CHROMIUM_SHA256" != "skip" ]; then
		command -v sha256sum >/dev/null 2>&1 ||
			die "sha256sum is required to verify Chromium archive"
	fi

	mkdir -p "$CHROMIUM_CACHE_DIR"
	CACHE_TMP=$(mktemp -d "$CHROMIUM_CACHE_DIR/.tmp.XXXXXX")
	zip_path="$CACHE_TMP/chromium-linux.zip"
	download_chromium "$zip_path"

	if [ "$CHROMIUM_SHA256" != "skip" ]; then
		actual_sha256=$(sha256sum "$zip_path" | cut -d' ' -f1)
		[ "$actual_sha256" = "$CHROMIUM_SHA256" ] ||
			die "Chromium archive SHA-256 mismatch: expected $CHROMIUM_SHA256, got $actual_sha256"
	fi

	mkdir -p "$CACHE_TMP/extract"
	unzip -q "$zip_path" -d "$CACHE_TMP/extract" ||
		die "failed to extract Chromium archive"
	extracted_dir=
	if [ -d "$CACHE_TMP/extract/chrome-linux" ]; then
		extracted_dir="$CACHE_TMP/extract/chrome-linux"
	elif [ -d "$CACHE_TMP/extract/chrome-linux64" ]; then
		extracted_dir="$CACHE_TMP/extract/chrome-linux64"
	else
		die "unexpected Chromium archive layout (expected chrome-linux or chrome-linux64)"
	fi
	[ -x "$extracted_dir/chrome" ] ||
		die "extracted Chromium is missing executable chrome binary"

	rm -rf "$cache_chrome_dir"
	mv "$extracted_dir" "$cache_chrome_dir"
	rm -rf "$CACHE_TMP"
	CACHE_TMP=
}

[ -x "$NODE_BIN" ] || die "Node.js 22+ not found at $NODE_BIN; set CAIRN_NODE_BIN"
[ -x "$NODE_SRC/bin/node" ] || die "$NODE_SRC does not contain a Node runtime"
[ -f "$PACKAGE_JSON" ] || die "$PACKAGE_JSON is missing"
[ -f "$ICON_SVG" ] || die "$ICON_SVG is missing"
for icon_size in 128 256 512; do
	[ -f "$ASSETS_DIR/cairn-${icon_size}.png" ] ||
		die "$ASSETS_DIR/cairn-${icon_size}.png is missing"
done
command -v python3 >/dev/null 2>&1 ||
	die "python3 is required to read the package version"
command -v dpkg-deb >/dev/null 2>&1 || die "dpkg-deb is required"

case "$BUNDLE_SHELL" in
0 | 1)
	;;
*)
	die "CAIRN_BUNDLE_SHELL must be 0 or 1 (got: $BUNDLE_SHELL)"
	;;
esac

if [ "$BUNDLE_SHELL" = "1" ]; then
	[ -f "$SHELL_DIR/scripts/build.mjs" ] ||
		die "$SHELL_DIR/scripts/build.mjs is missing"
	[ -d "$SHELL_ELECTRON_DIR" ] ||
		die "Castlabs Electron runtime directory not found at $SHELL_ELECTRON_DIR; download Castlabs Electron v45.5.0+wvcus or set CAIRN_SHELL_ELECTRON_DIR (or CAIRN_BUNDLE_SHELL=0)"
	[ -x "$SHELL_ELECTRON_DIR/electron" ] ||
		die "Castlabs Electron binary missing or not executable at $SHELL_ELECTRON_DIR/electron; download Castlabs Electron v45.5.0+wvcus or set CAIRN_SHELL_ELECTRON_DIR"
fi

CHROME_SRC=
CHROME_VERSION_LABEL=
CHROME_REV_LABEL=
case "$BUNDLE_CHROME" in
0)
	;;
1 | auto)
	ensure_cached_chromium
	CHROME_SRC="$CHROMIUM_CACHE_DIR/chrome-linux"
	CHROME_VERSION_LABEL="$CHROMIUM_VERSION"
	CHROME_REV_LABEL="r${CHROMIUM_REV}"
	;;
*)
	[ -d "$BUNDLE_CHROME" ] ||
		die "CAIRN_BUNDLE_CHROME path is not a directory: $BUNDLE_CHROME"
	[ -x "$BUNDLE_CHROME/chrome" ] ||
		die "CAIRN_BUNDLE_CHROME directory does not contain executable chrome: $BUNDLE_CHROME/chrome"
	CHROME_SRC=$(CDPATH= cd -- "$BUNDLE_CHROME" && pwd)
	CHROME_REV_LABEL="custom"
	if [ "$BUNDLE_SHELL" = "0" ]; then
		CHROMIUM_ALLOWLIST_ONLY=1
	fi
	;;
esac

if [ "$CHROMIUM_ALLOWLIST_ONLY" = "1" ] && [ -n "$CHROME_SRC" ]; then
	for req_file in chrome chrome_crashpad_handler icudtl.dat libEGL.so libGLESv2.so libvk_swiftshader.so vk_swiftshader_icd.json v8_context_snapshot.bin locales/en-US.pak; do
		[ -e "$CHROME_SRC/$req_file" ] ||
			die "Chromium bundle missing required runtime file: $CHROME_SRC/$req_file"
	done
	has_pak=0
	for pak_file in "$CHROME_SRC"/*.pak; do
		if [ -f "$pak_file" ]; then
			has_pak=1
			break
		fi
	done
	[ "$has_pak" = "1" ] ||
		die "Chromium bundle missing top-level *.pak resource files in: $CHROME_SRC"
fi

DEFAULT_VERSION=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$PACKAGE_JSON")
VERSION=${CAIRN_DEB_VERSION:-${EGO_DEB_VERSION:-$DEFAULT_VERSION}}
OUT=${CAIRN_DEB_OUT:-${EGO_DEB_OUT:-$HOME/Downloads/cairn_${VERSION}_amd64.deb}}

log "Building Cairn ($("$NODE_BIN" --version)) ..."
(cd "$PKG_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm run build >/dev/null) ||
	die "npm run build failed"
[ -f "$PKG_DIR/dist/out/index.js" ] || die "dist/out/index.js is missing"
[ -f "$PKG_DIR/dist/out/host.js" ] || die "dist/out/host.js is missing"
[ -f "$PKG_DIR/dist/out/worker-spa-runtime.js" ] ||
	die "dist/out/worker-spa-runtime.js is missing"
[ -x "$PKG_DIR/dist/out/bin/cairn-fast-open" ] ||
	die "dist/out/bin/cairn-fast-open is missing (a C compiler is required to compile package/cairn/src/linux/native/cairn-fast-open.c)"

if [ "$BUNDLE_SHELL" = "1" ] || [ -f "$SHELL_DIR/scripts/build.mjs" ]; then
	log "Building Cairn Native Shell ($("$NODE_BIN" --version)) ..."
	(cd "$SHELL_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" "$NODE_BIN" scripts/build.mjs >/dev/null) ||
		die "package/cairn-shell build failed"
	for shell_req in main.cjs preload-ui.cjs package.json ui/topbar.html ui/topbar.js ui/overlay.html ui/overlay.js ui/themes.css ui/shared.css studio/3d-studio.html studio/3d-studio.js studio/3d-studio.css; do
		[ -f "$SHELL_DIR/dist/$shell_req" ] ||
			die "package/cairn-shell/dist/$shell_req is missing after build"
	done
fi

WORK=$(mktemp -d)
PKG="$WORK/pkg"

mkdir -p "$PKG/opt/cairn/lib" \
	"$PKG/opt/cairn/node/bin" \
	"$PKG/usr/bin" \
	"$PKG/usr/share/applications" \
	"$PKG/usr/share/icons/hicolor/scalable/apps" \
	"$PKG/usr/share/icons/hicolor/128x128/apps" \
	"$PKG/usr/share/icons/hicolor/256x256/apps" \
	"$PKG/usr/share/icons/hicolor/512x512/apps" \
	"$PKG/usr/share/doc/cairn" \
	"$PKG/DEBIAN"

cp "$NODE_BIN" "$PKG/opt/cairn/node/bin/node"
chmod 0755 "$PKG/opt/cairn/node" "$PKG/opt/cairn/node/bin" "$PKG/opt/cairn/node/bin/node"
if [ -f "$NODE_SRC/LICENSE" ]; then
	cp "$NODE_SRC/LICENSE" "$PKG/opt/cairn/node/LICENSE"
	chmod 0644 "$PKG/opt/cairn/node/LICENSE"
fi
if [ "$NODE_STRIP" = "1" ]; then
	if command -v strip >/dev/null 2>&1; then
		before_size=$(du -sh "$PKG/opt/cairn/node/bin/node" | cut -f1)
		chmod u+w "$PKG/opt/cairn/node/bin/node"
		strip --strip-unneeded "$PKG/opt/cairn/node/bin/node"
		chmod 0755 "$PKG/opt/cairn/node/bin/node"
		after_size=$(du -sh "$PKG/opt/cairn/node/bin/node" | cut -f1)
		log "Stripped staged Node.js binary ($before_size -> $after_size)"
	else
		log "notice: strip command not found; leaving staged Node.js binary unstripped"
	fi
fi
"$PKG/opt/cairn/node/bin/node" -e "process.exit(0)" ||
	die "staged Node.js binary failed smoke check: $PKG/opt/cairn/node/bin/node"
cp -a "$PKG_DIR/dist/out" "$PKG/opt/cairn/lib/out"
if [ -f "$SHELL_DIR/dist/studio/3d-studio.html" ]; then
	mkdir -p "$PKG/opt/cairn/lib/out/assets/studio"
	for studio_file in 3d-studio.html 3d-studio.js 3d-studio.css; do
		[ -f "$SHELL_DIR/dist/studio/$studio_file" ] ||
			die "package/cairn-shell/dist/studio/$studio_file is missing"
		cp "$SHELL_DIR/dist/studio/$studio_file" \
			"$PKG/opt/cairn/lib/out/assets/studio/$studio_file"
	done
fi
# Chrome writes 0600 Cached Theme.pak files into loaded theme directories at runtime;
# strip them from the staged package and enforce world-readable asset permissions.
if [ -d "$PKG/opt/cairn/lib/out/assets" ]; then
	find "$PKG/opt/cairn/lib/out/assets" -name "Cached Theme.pak" -delete
	chmod -R u+rwX,go+rX,go-w "$PKG/opt/cairn/lib/out/assets"
fi
if [ -d "$PKG/opt/cairn/lib/out/bin" ]; then
	chmod 0755 "$PKG/opt/cairn/lib/out/bin"
	find "$PKG/opt/cairn/lib/out/bin" -type f -exec chmod 0755 {} +
fi
SHELL_DESC_VER=
if [ "$BUNDLE_SHELL" = "1" ]; then
	log "Staging Cairn Native Shell ($SHELL_ELECTRON_DIR) ..."
	mkdir -p "$PKG/opt/cairn/shell"
	cp -a "$SHELL_ELECTRON_DIR/." "$PKG/opt/cairn/shell/"
	[ -x "$PKG/opt/cairn/shell/electron" ] ||
		die "staged Electron binary is missing or not executable: $PKG/opt/cairn/shell/electron"
	rm -rf "$PKG/opt/cairn/shell/app"
	mkdir -p "$PKG/opt/cairn/shell/app"
	cp -a "$SHELL_DIR/dist/." "$PKG/opt/cairn/shell/app/"
	for shell_req in main.cjs preload-ui.cjs package.json ui/topbar.html ui/topbar.js ui/overlay.html ui/overlay.js ui/themes.css ui/shared.css studio/3d-studio.html studio/3d-studio.js studio/3d-studio.css; do
		[ -f "$PKG/opt/cairn/shell/app/$shell_req" ] ||
			die "staged shell app file is missing: $PKG/opt/cairn/shell/app/$shell_req"
	done
	if [ "$SHELL_TRIM_LOCALES" = "1" ]; then
		trim_locales_dir "$PKG/opt/cairn/shell/locales"
	fi
	SHELL_STRIPPED=0
	if [ "$SHELL_STRIP" = "1" ] && [ -f "$PKG/opt/cairn/shell/electron" ]; then
		if command -v strip >/dev/null 2>&1; then
			before_size=$(du -sh "$PKG/opt/cairn/shell/electron" | cut -f1)
			chmod u+w "$PKG/opt/cairn/shell/electron"
			strip --strip-unneeded "$PKG/opt/cairn/shell/electron"
			chmod 0755 "$PKG/opt/cairn/shell/electron"
			after_size=$(du -sh "$PKG/opt/cairn/shell/electron" | cut -f1)
			log "Stripped staged Electron binary ($before_size -> $after_size)"
			SHELL_STRIPPED=1
		else
			log "notice: strip command not found; leaving staged Electron binary unstripped"
		fi
	fi
	SHELL_ELECTRON_VER=
	if [ -f "$PKG/opt/cairn/shell/version" ]; then
		SHELL_ELECTRON_VER=$(tr -d '\r\n' <"$PKG/opt/cairn/shell/version")
	fi
	SHELL_VERSIONS=$(ELECTRON_RUN_AS_NODE=1 "$PKG/opt/cairn/shell/electron" -e \
		'process.stdout.write((process.versions.electron||"")+"|"+(process.versions.chrome||""))' 2>/dev/null || true)
	SHELL_RUNTIME_ELECTRON_VER=${SHELL_VERSIONS%%|*}
	SHELL_CHROMIUM_VER=${SHELL_VERSIONS#*|}
	if [ "$SHELL_CHROMIUM_VER" = "$SHELL_VERSIONS" ]; then
		SHELL_CHROMIUM_VER=
	fi
	[ -n "$SHELL_ELECTRON_VER" ] || SHELL_ELECTRON_VER=${SHELL_RUNTIME_ELECTRON_VER:-unknown}
	[ -n "$SHELL_CHROMIUM_VER" ] || SHELL_CHROMIUM_VER=unknown
	SHELL_BUILD_TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	cat >"$PKG/opt/cairn/shell/BUILD_INFO" <<SHELL_BUILD_INFO
electron_version=$SHELL_ELECTRON_VER
chromium_version=$SHELL_CHROMIUM_VER
build_timestamp=$SHELL_BUILD_TS
trimmed_locales=$SHELL_TRIM_LOCALES
stripped=$SHELL_STRIPPED
SHELL_BUILD_INFO
	chmod -R u+rwX,go+rX,go-w "$PKG/opt/cairn/shell"
	chmod 0755 "$PKG/opt/cairn/shell/electron"
	# Do not set SUID on chrome-sandbox inside .deb to avoid dpkg permission issues.
	for shell_helper in chrome-sandbox chrome_crashpad_handler; do
		if [ -f "$PKG/opt/cairn/shell/$shell_helper" ]; then
			chmod 0755 "$PKG/opt/cairn/shell/$shell_helper"
		fi
	done
	# Stage the abi/4.0 AppArmor profile outside /etc/apparmor.d so postinst
	# installs it only on hosts that ship /etc/apparmor.d/abi/4.0 (Ubuntu 24.04+).
	cat >"$PKG/opt/cairn/shell/apparmor-cairn" <<'APPARMOR'
abi <abi/4.0>,
include <tunables/global>

profile cairn /opt/cairn/shell/electron flags=(unconfined) {
  userns,

  # Site-specific additions and overrides. See local/README for details.
  include if exists <local/cairn>
}
APPARMOR
	chmod 0644 "$PKG/opt/cairn/shell/apparmor-cairn"
	SHELL_DESC_VER="$SHELL_ELECTRON_VER"
fi
BUNDLED_VER=
if [ -n "$CHROME_SRC" ]; then
	log "Staging Chromium ($CHROME_SRC) ..."
	if [ "$CHROMIUM_ALLOWLIST_ONLY" = "1" ]; then
		mkdir -p "$PKG/opt/cairn/chrome/locales"
		for req_exe in chrome chrome_crashpad_handler libEGL.so libGLESv2.so libvk_swiftshader.so; do
			cp -a "$CHROME_SRC/$req_exe" "$PKG/opt/cairn/chrome/$req_exe"
			chmod 0755 "$PKG/opt/cairn/chrome/$req_exe"
		done
		for req_data in icudtl.dat vk_swiftshader_icd.json v8_context_snapshot.bin; do
			cp -a "$CHROME_SRC/$req_data" "$PKG/opt/cairn/chrome/$req_data"
			chmod 0644 "$PKG/opt/cairn/chrome/$req_data"
		done
		for pak_file in "$CHROME_SRC"/*.pak; do
			[ -f "$pak_file" ] || continue
			cp -a "$pak_file" "$PKG/opt/cairn/chrome/"
			chmod 0644 "$PKG/opt/cairn/chrome/$(basename "$pak_file")"
		done
		cp -a "$CHROME_SRC/locales/en-US.pak" "$PKG/opt/cairn/chrome/locales/en-US.pak"
		chmod 0644 "$PKG/opt/cairn/chrome/locales/en-US.pak"
		for extra_loc in zh-CN.pak zh-TW.pak; do
			if [ -f "$CHROME_SRC/locales/$extra_loc" ]; then
				cp -a "$CHROME_SRC/locales/$extra_loc" "$PKG/opt/cairn/chrome/locales/$extra_loc"
				chmod 0644 "$PKG/opt/cairn/chrome/locales/$extra_loc"
			fi
		done
	else
		cp -a "$CHROME_SRC" "$PKG/opt/cairn/chrome"
	fi
	[ -x "$PKG/opt/cairn/chrome/chrome" ] ||
		die "staged Chromium binary is missing or not executable: $PKG/opt/cairn/chrome/chrome"
	BUNDLED_VER=$("$PKG/opt/cairn/chrome/chrome" --version 2>/dev/null || true)
	BUNDLED_VER=$(printf '%s' "$BUNDLED_VER" | tr -d '\r' | sed 's/[[:space:]]*$//')
	if [ "$ALLOW_BUNDLED_CFT" != "1" ] &&
		printf '%s' "$BUNDLED_VER" | grep -qi 'Chrome for Testing'; then
		die "refusing to bundle Chrome for Testing ($BUNDLED_VER) because it displays a non-dismissible testing infobar; use open-source Chromium or set CAIRN_ALLOW_BUNDLED_CFT=1"
	fi
	if [ "$CHROMIUM_ALLOWLIST_ONLY" != "1" ] && [ "$CHROMIUM_TRIM_LOCALES" = "1" ]; then
		trim_locales_dir "$PKG/opt/cairn/chrome/locales"
	fi
	CHROME_STRIPPED=0
	if [ "$CHROMIUM_STRIP" = "1" ] && [ -f "$PKG/opt/cairn/chrome/chrome" ]; then
		if command -v strip >/dev/null 2>&1; then
			before_size=$(du -sh "$PKG/opt/cairn/chrome/chrome" | cut -f1)
			for bin_target in chrome chrome_crashpad_handler libEGL.so libGLESv2.so libvk_swiftshader.so; do
				target_path="$PKG/opt/cairn/chrome/$bin_target"
				if [ -f "$target_path" ]; then
					magic=$(dd if="$target_path" bs=1 count=4 2>/dev/null | od -An -tx1 | tr -d ' \n')
					if [ "$magic" = "7f454c46" ]; then
						chmod u+w "$target_path"
						strip --strip-unneeded "$target_path"
						chmod 0755 "$target_path"
						CHROME_STRIPPED=1
					fi
				fi
			done
			after_size=$(du -sh "$PKG/opt/cairn/chrome/chrome" | cut -f1)
			if [ "$CHROME_STRIPPED" = "1" ]; then
				log "Stripped staged Chromium binary ($before_size -> $after_size)"
			fi
		else
			log "notice: strip command not found; leaving staged Chromium binary unstripped"
		fi
	fi
	if [ -z "$CHROME_VERSION_LABEL" ]; then
		CHROME_VERSION_LABEL=${BUNDLED_VER:-custom}
	fi
	cat >"$PKG/opt/cairn/chrome/BUILD_INFO" <<BUILD_INFO
version=$CHROME_VERSION_LABEL
revision=$CHROME_REV_LABEL
detected_version=$BUNDLED_VER
trimmed_locales=$CHROMIUM_TRIM_LOCALES
stripped=$CHROME_STRIPPED
allowlist_only=$CHROMIUM_ALLOWLIST_ONLY
BUILD_INFO
	chmod -R u+rwX,go+rX,go-w "$PKG/opt/cairn/chrome"
	chmod 0755 "$PKG/opt/cairn/chrome/chrome"
	cat >"$PKG/opt/cairn/chrome/apparmor-cairn" <<'APPARMOR_CHROME'
abi <abi/4.0>,
include <tunables/global>

profile cairn-chrome /opt/cairn/chrome/chrome flags=(unconfined) {
  userns,

  include if exists <local/cairn-chrome>
}
APPARMOR_CHROME
	chmod 0644 "$PKG/opt/cairn/chrome/apparmor-cairn"
fi
cp "$ICON_SVG" "$PKG/usr/share/icons/hicolor/scalable/apps/cairn.svg"
for icon_size in 128 256 512; do
	cp "$ASSETS_DIR/cairn-${icon_size}.png" \
		"$PKG/usr/share/icons/hicolor/${icon_size}x${icon_size}/apps/cairn.png"
done

cat >"$PKG/usr/bin/cairn" <<'WRAPPER'
#!/bin/sh
set -eu

HOME_DIR=/opt/cairn
NODE_BIN="$HOME_DIR/node/bin/node"
CLI="$HOME_DIR/lib/out/index.js"

if [ ! -x "$NODE_BIN" ] || [ ! -f "$CLI" ]; then
	printf '%s\n' "cairn: installation is incomplete ($CLI missing); reinstall cairn" >&2
	exit 1
fi

export CAIRN_ASSETS_DIR="${CAIRN_ASSETS_DIR:-$HOME_DIR/lib/out/assets}"

if [ -x "$HOME_DIR/chrome/chrome" ]; then
	export CAIRN_CHROME_BIN="${CAIRN_CHROME_BIN:-$HOME_DIR/chrome/chrome}"
	export CAIRN_CHROMIUM_BIN="${CAIRN_CHROMIUM_BIN:-$HOME_DIR/chrome/chrome}"
	if [ ! -x "$HOME_DIR/shell/electron" ]; then
		export CAIRN_BACKEND="${CAIRN_BACKEND:-chromium}"
	fi
fi

# The harness CLI reads a script from stdin; `nodejs` is accepted for script
# invocation, and `-e CODE` is translated to that stdin form.
if [ "${1:-}" = "nodejs" ]; then
	shift
fi

case "${1:-}" in
-e | --eval)
	[ "$#" -ge 2 ] || {
		printf '%s\n' "cairn: $1 requires a JavaScript argument" >&2
		exit 2
	}
	code=$2
	shift 2
	printf '%s\n' "$code" | "$NODE_BIN" "$CLI" "$@"
	exit $?
	;;
esac

case "${1:-}" in
open | theme)
	if [ -x "$HOME_DIR/lib/out/bin/cairn-fast-open" ]; then
		export CAIRN_NODE_BIN="$NODE_BIN" CAIRN_CLI_JS="$CLI"
		exec "$HOME_DIR/lib/out/bin/cairn-fast-open" "$@"
	fi
	;;
esac

exec "$NODE_BIN" "$CLI" "$@"
WRAPPER
chmod 0755 "$PKG/usr/bin/cairn"

cat >"$PKG/usr/share/applications/cairn.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Cairn
Comment=Linux-native AI agent browser runtime
Exec=/usr/bin/cairn open %u
Icon=cairn
Terminal=false
Categories=Network;WebBrowser;
MimeType=x-scheme-handler/http;x-scheme-handler/https;
StartupNotify=true
StartupWMClass=cairn-shell
Actions=new-window;chrome-engine;

[Desktop Action new-window]
Name=New Cairn Window
Exec=/usr/bin/cairn open --new-window %u

[Desktop Action chrome-engine]
Name=Open in System Chrome
Exec=/usr/bin/cairn open --engine=chrome %u
DESKTOP
chmod 0644 "$PKG/usr/share/applications/cairn.desktop" \
	"$PKG/usr/share/icons/hicolor/scalable/apps/cairn.svg" \
	"$PKG/usr/share/icons/hicolor/128x128/apps/cairn.png" \
	"$PKG/usr/share/icons/hicolor/256x256/apps/cairn.png" \
	"$PKG/usr/share/icons/hicolor/512x512/apps/cairn.png"
if [ "$BUNDLE_SHELL" = "0" ] && [ -n "$CHROME_SRC" ]; then
	sed 's/^StartupWMClass=cairn-shell$/StartupWMClass=cairn-chrome/' \
		"$PKG/usr/share/applications/cairn.desktop" \
		>"$PKG/usr/share/applications/cairn.desktop.tmp"
	mv "$PKG/usr/share/applications/cairn.desktop.tmp" \
		"$PKG/usr/share/applications/cairn.desktop"
	chmod 0644 "$PKG/usr/share/applications/cairn.desktop"
fi

cat >"$PKG/usr/share/doc/cairn/copyright" <<'COPYRIGHT'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/

Files: *
Copyright: 2026 tomato <tomatofrank99@gmail.com>
License: Apache-2.0
 Licensed under the Apache License, Version 2.0 (the "License");
 you may not use this file except in compliance with the License.
 You may obtain a copy of the License at
 .
 https://www.apache.org/licenses/LICENSE-2.0
 .
 Unless required by applicable law or agreed to in writing, software
 distributed under the License is distributed on an "AS IS" BASIS,
 WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 See the License for the specific language governing permissions and
 limitations under the License.
 .
 On Debian systems, the complete text of the Apache License, Version 2.0
 can be found in `/usr/share/common-licenses/Apache-2.0'.

Files: opt/cairn/lib/out/*
Copyright: 2026 tomato <tomatofrank99@gmail.com>
           2026 CitroLabs
License: Apache-2.0 and MIT
 Compiled Cairn runtime bundles combine Apache-2.0 Cairn code with portions
 derived from citrolabs/ego-lite under the MIT License (see NOTICE):
 .
 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights
 to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 copies of the Software, and to permit persons to whom the Software is
 furnished to do so, subject to the following conditions:
 .
 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.
 .
 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 SOFTWARE.
COPYRIGHT
if [ "$BUNDLE_SHELL" = "1" ]; then
	cat >>"$PKG/usr/share/doc/cairn/copyright" <<'SHELL_COPYRIGHT'

Files: opt/cairn/shell/*
Copyright: Electron contributors, Castlabs GmbH, and The Chromium Authors
License: MIT and BSD-3-Clause
 See /opt/cairn/shell/LICENSE and /opt/cairn/shell/LICENSES.chromium.html
 (when present) for the Electron and Chromium license notices.
SHELL_COPYRIGHT
fi
if [ -n "$CHROME_SRC" ]; then
	cat >>"$PKG/usr/share/doc/cairn/copyright" <<'CHROMIUM_COPYRIGHT'

Files: opt/cairn/chrome/*
Copyright: The Chromium Authors
License: BSD-3-Clause
 Redistribution and use in source and binary forms, with or without
 modification, are permitted provided that the following conditions are
 met:
 .
    * Redistributions of source code must retain the above copyright
 notice, this list of conditions and the following disclaimer.
    * Redistributions in binary form must reproduce the above
 copyright notice, this list of conditions and the following disclaimer
 in the documentation and/or other materials provided with the
 distribution.
    * Neither the name of Google Inc. nor the names of its
 contributors may be used to endorse or promote products derived from
 this software without specific prior written permission.
 .
 THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
 "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
 LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
 A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
 OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
 SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
 LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
 DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
 THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
CHROMIUM_COPYRIGHT
fi
gzip -9n -c "$PKG/usr/share/doc/cairn/copyright" \
	>"$PKG/usr/share/doc/cairn/copyright.gz"

INSTALLED_SIZE=$(du -sk "$PKG" | cut -f1)
GUI_DEPENDS="libc6 (>= 2.31), ca-certificates, libasound2t64 | libasound2, libatk1.0-0t64 | libatk1.0-0, libatk-bridge2.0-0t64 | libatk-bridge2.0-0, libcups2t64 | libcups2, libdbus-1-3, libdrm2, libexpat1, libgbm1, libglib2.0-0t64 | libglib2.0-0, libnspr4, libnss3, libpango-1.0-0, libcairo2, libx11-6, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2, libxcb1, xdg-utils, fonts-liberation | fonts-dejavu-core"
if [ "$BUNDLE_SHELL" = "1" ] && [ -n "$CHROME_SRC" ]; then
	BUNDLED_DESC_VER=${BUNDLED_VER:-Chromium $CHROMIUM_VERSION}
	cat >"$PKG/DEBIAN/control" <<CONTROL
Package: cairn
Version: $VERSION
Architecture: amd64
Maintainer: tomato <tomatofrank99@gmail.com>
Installed-Size: $INSTALLED_SIZE
Section: utils
Priority: optional
Depends: $GUI_DEPENDS
Homepage: https://github.com/tomato991/cairn-browser
Description: Cairn, a Linux-native AI agent browser runtime and native desktop shell
 cairn provides a Linux-native desktop browser shell and drives Chrome over
 the Chrome DevTools Protocol for AI agents, exposing a compact snapshot/ref
 workflow with task spaces and site skills.
 .
 This package bundles its own Node.js 22 runtime, the harness build, Cairn
 Native Shell (Electron $SHELL_DESC_VER), and Chromium ($BUNDLED_DESC_VER)
 under /opt/cairn, so it requires neither system Node.js nor a host browser.
CONTROL
elif [ "$BUNDLE_SHELL" = "1" ]; then
	cat >"$PKG/DEBIAN/control" <<CONTROL
Package: cairn
Version: $VERSION
Architecture: amd64
Maintainer: tomato <tomatofrank99@gmail.com>
Installed-Size: $INSTALLED_SIZE
Section: utils
Priority: optional
Depends: $GUI_DEPENDS
Suggests: google-chrome-stable | brave-browser | firefox
Homepage: https://github.com/tomato991/cairn-browser
Description: Cairn, a Linux-native AI agent browser runtime and native desktop shell
 cairn provides a Linux-native desktop browser shell and drives Chrome over
 the Chrome DevTools Protocol for AI agents, exposing a compact snapshot/ref
 workflow with task spaces and site skills.
 .
 This package bundles its own Node.js 22 runtime, the harness build, and Cairn
 Native Shell (Electron $SHELL_DESC_VER) under /opt/cairn, so desktop windows
 work without system Node.js or a host browser. System Chrome or Chromium is
 recommended for headless automation and --engine=chrome fallback.
CONTROL
elif [ -n "$CHROME_SRC" ]; then
	BUNDLED_DESC_VER=${BUNDLED_VER:-Chromium $CHROMIUM_VERSION}
	cat >"$PKG/DEBIAN/control" <<CONTROL
Package: cairn
Version: $VERSION
Architecture: amd64
Maintainer: tomato <tomatofrank99@gmail.com>
Installed-Size: $INSTALLED_SIZE
Section: utils
Priority: optional
Depends: $GUI_DEPENDS
Homepage: https://github.com/tomato991/cairn-browser
Description: Cairn, a Linux-native AI agent browser runtime and Chrome/CDP host
 cairn drives Chrome over the Chrome DevTools Protocol for AI agents,
 exposing a compact snapshot/ref workflow with task spaces and site skills.
 .
 This package bundles its own Node.js 22 runtime, the harness build, and
 Chromium ($BUNDLED_DESC_VER) under /opt/cairn, so it requires neither
 system Node.js nor a host Chrome/Chromium browser.
CONTROL
else
	cat >"$PKG/DEBIAN/control" <<CONTROL
Package: cairn
Version: $VERSION
Architecture: amd64
Maintainer: tomato <tomatofrank99@gmail.com>
Installed-Size: $INSTALLED_SIZE
Section: utils
Priority: optional
Depends: libc6 (>= 2.31), ca-certificates
Suggests: google-chrome-stable | brave-browser | firefox
Homepage: https://github.com/tomato991/cairn-browser
Description: Cairn, a Linux-native AI agent browser runtime and Chrome/CDP host
 cairn drives Chrome over the Chrome DevTools Protocol for AI agents,
 exposing a compact snapshot/ref workflow with task spaces and site skills.
 .
 This package bundles its own Node.js 22 runtime and the harness build
 under /opt/cairn, so it does not depend on the system Node.js.
 Chrome or Chromium is required at runtime and is not bundled.
CONTROL
fi

cat >"$PKG/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e

found_chrome=
if [ -x /opt/cairn/chrome/chrome ]; then
	found_chrome=/opt/cairn/chrome/chrome
else
	for name in google-chrome google-chrome-stable chromium chromium-browser; do
		if command -v "$name" >/dev/null 2>&1; then
			found_chrome=$name
			break
		fi
	done
fi

if [ -z "$found_chrome" ]; then
	if [ -x /opt/cairn/shell/electron ]; then
		printf '%s\n' \
			"cairn: bundled Cairn Native Shell at /opt/cairn/shell/electron." \
			"cairn: install google-chrome-stable (or chromium) if you use --engine=chrome or headless mode." >&2
	else
		printf '%s\n' \
			"cairn: Chrome or Chromium was not found." \
			"cairn: install google-chrome-stable (or chromium) before using it." >&2
	fi
fi

if [ -f /opt/cairn/shell/apparmor-cairn ] && [ -f /etc/apparmor.d/abi/4.0 ]; then
	mkdir -p /etc/apparmor.d
	cp /opt/cairn/shell/apparmor-cairn /etc/apparmor.d/cairn
	chmod 0644 /etc/apparmor.d/cairn
	if command -v apparmor_parser >/dev/null 2>&1; then
		apparmor_parser -r -T -W /etc/apparmor.d/cairn >/dev/null 2>&1 || true
	fi
fi
if [ -f /opt/cairn/chrome/apparmor-cairn ] && [ -f /etc/apparmor.d/abi/4.0 ]; then
	mkdir -p /etc/apparmor.d
	cp /opt/cairn/chrome/apparmor-cairn /etc/apparmor.d/cairn-chrome
	chmod 0644 /etc/apparmor.d/cairn-chrome
	if command -v apparmor_parser >/dev/null 2>&1; then
		apparmor_parser -r -T -W /etc/apparmor.d/cairn-chrome >/dev/null 2>&1 || true
	fi
fi

if command -v update-desktop-database >/dev/null 2>&1; then
	update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
	gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi

(cd / && /usr/bin/cairn --help) >/dev/null 2>&1 || true

exit 0
POSTINST

cat >"$PKG/DEBIAN/prerm" <<'PRERM'
#!/bin/sh
set -e

# Stop the shared Linux host so no Chrome process outlives the package.
/usr/bin/cairn stop >/dev/null 2>&1 || true

exit 0
PRERM

cat >"$PKG/DEBIAN/postrm" <<'POSTRM'
#!/bin/sh
set -e

case "${1:-}" in
remove | purge)
	if [ -f /etc/apparmor.d/cairn ]; then
		if command -v apparmor_parser >/dev/null 2>&1; then
			apparmor_parser -R /etc/apparmor.d/cairn >/dev/null 2>&1 || true
		fi
		rm -f /etc/apparmor.d/cairn
	fi
	if [ -f /etc/apparmor.d/cairn-chrome ]; then
		if command -v apparmor_parser >/dev/null 2>&1; then
			apparmor_parser -R /etc/apparmor.d/cairn-chrome >/dev/null 2>&1 || true
		fi
		rm -f /etc/apparmor.d/cairn-chrome
	fi
	;;
esac

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
	gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi
if [ -f /opt/cairn/shell/apparmor-cairn ] && [ -f /etc/apparmor.d/abi/4.0 ]; then
	mkdir -p /etc/apparmor.d
	cp /opt/cairn/shell/apparmor-cairn /etc/apparmor.d/cairn
	chmod 0644 /etc/apparmor.d/cairn
	if command -v apparmor_parser >/dev/null 2>&1; then
		apparmor_parser -r -T -W /etc/apparmor.d/cairn >/dev/null 2>&1 || true
	fi
fi
if [ -f /opt/cairn/chrome/apparmor-cairn ] && [ -f /etc/apparmor.d/abi/4.0 ]; then
	mkdir -p /etc/apparmor.d
	cp /opt/cairn/chrome/apparmor-cairn /etc/apparmor.d/cairn-chrome
	chmod 0644 /etc/apparmor.d/cairn-chrome
	if command -v apparmor_parser >/dev/null 2>&1; then
		apparmor_parser -r -T -W /etc/apparmor.d/cairn-chrome >/dev/null 2>&1 || true
	fi
fi

if command -v update-desktop-database >/dev/null 2>&1; then
	update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
fi

exit 0
POSTRM
chmod 0755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/prerm" "$PKG/DEBIAN/postrm"

mkdir -p "$(dirname "$OUT")"
if [ "$BUNDLE_SHELL" = "1" ] || [ -n "$CHROME_SRC" ]; then
	dpkg-deb -Zxz -z"$DEB_ZLEVEL" --build --root-owner-group "$PKG" "$OUT" >/dev/null
else
	dpkg-deb --build --root-owner-group "$PKG" "$OUT" >/dev/null
fi
deb_bytes=$(wc -c <"$OUT" | tr -d '[:space:]')
log "Built $OUT ($(du -h "$OUT" | cut -f1), ${deb_bytes} bytes; shell=${BUNDLE_SHELL}, chrome=${BUNDLE_CHROME})"
