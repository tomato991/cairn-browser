#!/bin/sh
# Build the self-contained Cairn Linux .deb for the CLI and desktop entry.
#
#   sh skills/ego-browser/scripts/build-deb.sh
#   CAIRN_DEB_VERSION=0.2.3 sh skills/ego-browser/scripts/build-deb.sh
#
# By default the package version comes from package/cairn/package.json, and
# only the primary package is written:
#   cairn_<version>_amd64.deb              installs /usr/bin/cairn
#
# Set CAIRN_DEB_BUILD_COMPAT=1 to also build the opt-in legacy shim:
#   cairn-ego-compat_<version>_amd64.deb   installs /usr/bin/ego-browser as a
#                                          shim that execs cairn, and depends
#                                          on the matching cairn version.
#
# Set CAIRN_DEB_COMPAT_ALIAS=1 for the pre-split behavior: build only the main
# package and ship /usr/bin/ego-browser as a symlink inside it.
#
# Requires Node.js 22+ with npm, dpkg-deb, and a Chrome/Chromium at runtime.
# The package bundles its own Node runtime, so the target needs no system node.

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/../../.." && pwd)
PKG_DIR="$REPO_DIR/package/cairn"
NODE_SRC=${CAIRN_NODE_SRC:-${EGO_NODE_SRC:-$HOME/.local/node22}}
NODE_BIN=${CAIRN_NODE_BIN:-${EGO_NODE_BIN:-$NODE_SRC/bin/node}}
PACKAGE_JSON="$PKG_DIR/package.json"
COMPAT_ALIAS=${CAIRN_DEB_COMPAT_ALIAS:-${EGO_DEB_COMPAT_ALIAS:-0}}
BUILD_COMPAT=${CAIRN_DEB_BUILD_COMPAT:-${EGO_DEB_BUILD_COMPAT:-0}}
ICON_SVG="$REPO_DIR/docs/assets/cairn.svg"
ASSETS_DIR="$REPO_DIR/package/cairn/assets"

log() {
	printf '%s\n' "$*" >&2
}

die() {
	log "error: $*"
	exit 1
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

DEFAULT_VERSION=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$PACKAGE_JSON")
VERSION=${CAIRN_DEB_VERSION:-${EGO_DEB_VERSION:-$DEFAULT_VERSION}}
OUT=${CAIRN_DEB_OUT:-${EGO_DEB_OUT:-$HOME/Downloads/cairn_${VERSION}_amd64.deb}}
COMPAT_OUT=${CAIRN_DEB_COMPAT_OUT:-${EGO_DEB_COMPAT_OUT:-$HOME/Downloads/cairn-ego-compat_${VERSION}_amd64.deb}}

log "Building Cairn ($("$NODE_BIN" --version)) ..."
(cd "$PKG_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm run build >/dev/null) ||
	die "npm run build failed"
[ -f "$PKG_DIR/dist/out/index.js" ] || die "dist/out/index.js is missing"
[ -f "$PKG_DIR/dist/out/host.js" ] || die "dist/out/host.js is missing"
[ -f "$PKG_DIR/dist/out/worker-spa-runtime.js" ] ||
	die "dist/out/worker-spa-runtime.js is missing"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT INT TERM
PKG="$WORK/pkg"

mkdir -p "$PKG/opt/cairn/lib" \
	"$PKG/usr/bin" \
	"$PKG/usr/share/applications" \
	"$PKG/usr/share/icons/hicolor/scalable/apps" \
	"$PKG/usr/share/icons/hicolor/128x128/apps" \
	"$PKG/usr/share/icons/hicolor/256x256/apps" \
	"$PKG/usr/share/icons/hicolor/512x512/apps" \
	"$PKG/usr/share/doc/cairn" \
	"$PKG/DEBIAN"

cp -a "$NODE_SRC" "$PKG/opt/cairn/node"
cp -a "$PKG_DIR/dist/out" "$PKG/opt/cairn/lib/out"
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

# The harness CLI reads a script from stdin; `nodejs` is accepted for parity
# with the upstream ego-browser command, and `-e CODE` is translated to that
# stdin form.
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

if [ "${1:-}" = "open" ] && [ -x "$HOME_DIR/lib/out/bin/cairn-fast-open" ]; then
	export CAIRN_NODE_BIN="$NODE_BIN" CAIRN_CLI_JS="$CLI"
	exec "$HOME_DIR/lib/out/bin/cairn-fast-open" "$@"
fi

exec "$NODE_BIN" "$CLI" "$@"
WRAPPER
chmod 0755 "$PKG/usr/bin/cairn"

if [ "$COMPAT_ALIAS" = "1" ]; then
	ln -s cairn "$PKG/usr/bin/ego-browser"
fi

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
StartupNotify=false
StartupWMClass=Cairn
Actions=new-window;

[Desktop Action new-window]
Name=New Window
Exec=/usr/bin/cairn open %u
DESKTOP
chmod 0644 "$PKG/usr/share/applications/cairn.desktop" \
	"$PKG/usr/share/icons/hicolor/scalable/apps/cairn.svg" \
	"$PKG/usr/share/icons/hicolor/128x128/apps/cairn.png" \
	"$PKG/usr/share/icons/hicolor/256x256/apps/cairn.png" \
	"$PKG/usr/share/icons/hicolor/512x512/apps/cairn.png"

cat >"$PKG/usr/share/doc/cairn/copyright" <<'COPYRIGHT'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/

Files: *
Copyright: 2026 CitroLabs
           2026 tomato <tomatofrank99@gmail.com>
License: MIT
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
gzip -9n -c "$PKG/usr/share/doc/cairn/copyright" \
	>"$PKG/usr/share/doc/cairn/copyright.gz"

INSTALLED_SIZE=$(du -sk "$PKG" | cut -f1)
cat >"$PKG/DEBIAN/control" <<CONTROL
Package: cairn
Version: $VERSION
Architecture: amd64
Maintainer: tomato <tomatofrank99@gmail.com>
Installed-Size: $INSTALLED_SIZE
Section: utils
Priority: optional
Depends: libc6 (>= 2.31), ca-certificates
Recommends: google-chrome-stable | chromium
Homepage: https://github.com/tomato991/cairn-browser
Description: Cairn, a Linux-native AI agent browser runtime and Chrome/CDP host
 cairn drives Chrome over the Chrome DevTools Protocol for AI agents,
 exposing a compact snapshot/ref workflow with task spaces and site skills.
 .
 This package bundles its own Node.js 22 runtime and the harness build
 under /opt/cairn, so it does not depend on the system Node.js.
 Chrome or Chromium is required at runtime and is not bundled.
CONTROL

cat >"$PKG/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e

found=
for name in google-chrome google-chrome-stable chromium chromium-browser; do
	if command -v "$name" >/dev/null 2>&1; then
		found=$name
		break
	fi
done

if [ -z "$found" ]; then
	printf '%s\n' \
		"cairn: Chrome or Chromium was not found." \
		"cairn: install google-chrome-stable (or chromium) before using it." >&2
fi

if command -v update-desktop-database >/dev/null 2>&1; then
	update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
	gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi

/usr/bin/cairn --help || true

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

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
	gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi
if command -v update-desktop-database >/dev/null 2>&1; then
	update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
fi

exit 0
POSTRM
chmod 0755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/prerm" "$PKG/DEBIAN/postrm"

mkdir -p "$(dirname "$OUT")"
dpkg-deb --build --root-owner-group "$PKG" "$OUT" >/dev/null
log "Built $OUT ($(du -h "$OUT" | cut -f1))"

if [ "$COMPAT_ALIAS" != "1" ] && [ "$BUILD_COMPAT" = "1" ]; then
	COMPAT_PKG="$WORK/compat-pkg"
	mkdir -p "$COMPAT_PKG/usr/bin" \
		"$COMPAT_PKG/usr/share/doc/cairn-ego-compat" \
		"$COMPAT_PKG/DEBIAN"

	cat >"$COMPAT_PKG/usr/bin/ego-browser" <<'COMPAT_SHIM'
#!/bin/sh
set -eu
if [ ! -x /usr/bin/cairn ]; then
	printf '%s\n' "ego-browser: cairn is not installed; install the cairn package" >&2
	exit 127
fi
exec /usr/bin/cairn "$@"
COMPAT_SHIM
	chmod 0755 "$COMPAT_PKG/usr/bin/ego-browser"

	cp "$PKG/usr/share/doc/cairn/copyright" \
		"$COMPAT_PKG/usr/share/doc/cairn-ego-compat/copyright"
	gzip -9n -c "$COMPAT_PKG/usr/share/doc/cairn-ego-compat/copyright" \
		>"$COMPAT_PKG/usr/share/doc/cairn-ego-compat/copyright.gz"

	COMPAT_SIZE=$(du -sk "$COMPAT_PKG" | cut -f1)
	cat >"$COMPAT_PKG/DEBIAN/control" <<CONTROL
Package: cairn-ego-compat
Version: $VERSION
Architecture: amd64
Maintainer: tomato <tomatofrank99@gmail.com>
Installed-Size: $COMPAT_SIZE
Section: utils
Priority: optional
Depends: cairn (= $VERSION)
Homepage: https://github.com/tomato991/cairn-browser
Description: Compatibility shim providing the ego-browser command
 The upstream ego-browser command is kept as a thin wrapper that execs
 cairn with the same arguments, stdio and exit code. Install this package
 only when an existing workflow calls ego-browser by name.
CONTROL

	mkdir -p "$(dirname "$COMPAT_OUT")"
	dpkg-deb --build --root-owner-group "$COMPAT_PKG" "$COMPAT_OUT" >/dev/null
	log "Built $COMPAT_OUT ($(du -h "$COMPAT_OUT" | cut -f1))"
fi
