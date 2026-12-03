#!/bin/sh
# Build the self-contained Linux .deb for the CLI and desktop entry.
#
#   sh skills/ego-browser/scripts/build-deb.sh
#   EGO_DEB_VERSION=2.2.1-linux.3 sh skills/ego-browser/scripts/build-deb.sh
#
# Requires Node.js 22+ with npm, dpkg-deb, and a Chrome/Chromium at runtime.
# The package bundles its own Node runtime, so the target needs no system node.

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_DIR=$(CDPATH= cd -- "$SCRIPT_DIR/../../.." && pwd)
PKG_DIR="$REPO_DIR/package/ego-browser"
NODE_SRC=${EGO_NODE_SRC:-$HOME/.local/node22}
NODE_BIN=${EGO_NODE_BIN:-$NODE_SRC/bin/node}
VERSION=${EGO_DEB_VERSION:-2.2.1-linux.3}
OUT=${EGO_DEB_OUT:-$HOME/Downloads/ego-lite-linux_${VERSION}_amd64.deb}

log() {
	printf '%s\n' "$*" >&2
}

die() {
	log "error: $*"
	exit 1
}

[ -x "$NODE_BIN" ] || die "Node.js 22+ not found at $NODE_BIN; set EGO_NODE_BIN"
[ -x "$NODE_SRC/bin/node" ] || die "$NODE_SRC does not contain a Node runtime"
[ -f "$PKG_DIR/package.json" ] || die "$PKG_DIR/package.json is missing"
command -v dpkg-deb >/dev/null 2>&1 || die "dpkg-deb is required"

log "Building ego-browser ($("$NODE_BIN" --version)) ..."
(cd "$PKG_DIR" && PATH="$(dirname "$NODE_BIN"):$PATH" npm run build >/dev/null) ||
	die "npm run build failed"
[ -f "$PKG_DIR/dist/out/index.js" ] || die "dist/out/index.js is missing"

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT INT TERM
PKG="$WORK/pkg"

mkdir -p "$PKG/opt/ego-lite-linux/lib" \
	"$PKG/usr/bin" \
	"$PKG/usr/share/applications" \
	"$PKG/usr/share/icons/hicolor/512x512/apps" \
	"$PKG/usr/share/doc/ego-lite-linux" \
	"$PKG/DEBIAN"

cp -a "$NODE_SRC" "$PKG/opt/ego-lite-linux/node"
cp -a "$PKG_DIR/dist/out" "$PKG/opt/ego-lite-linux/lib/out"
cp "$REPO_DIR/skills/ego-browser/assets/logo.png" \
	"$PKG/usr/share/icons/hicolor/512x512/apps/ego-browser.png"

cat >"$PKG/usr/bin/ego-browser" <<'WRAPPER'
#!/bin/sh
set -eu

HOME_DIR=/opt/ego-lite-linux
NODE_BIN="$HOME_DIR/node/bin/node"
CLI="$HOME_DIR/lib/out/index.js"

if [ ! -x "$NODE_BIN" ] || [ ! -f "$CLI" ]; then
	printf '%s\n' "ego-browser: installation is incomplete ($CLI missing); reinstall ego-lite-linux" >&2
	exit 1
fi

# The harness CLI reads a script from stdin; `nodejs` is accepted for parity
# with the bundled app, and `-e CODE` is translated to that stdin form.
if [ "${1:-}" = "nodejs" ]; then
	shift
fi

case "${1:-}" in
-e | --eval)
	[ "$#" -ge 2 ] || {
		printf '%s\n' "ego-browser: $1 requires a JavaScript argument" >&2
		exit 2
	}
	code=$2
	shift 2
	printf '%s\n' "$code" | "$NODE_BIN" "$CLI" "$@"
	exit $?
	;;
esac

exec "$NODE_BIN" "$CLI" "$@"
WRAPPER
chmod 0755 "$PKG/usr/bin/ego-browser"

cat >"$PKG/usr/share/applications/ego-browser.desktop" <<'DESKTOP'
[Desktop Entry]
Type=Application
Name=Ego Browser
Comment=Browser automation runtime for AI agents
Exec=/usr/bin/ego-browser open %u
Icon=/usr/share/icons/hicolor/512x512/apps/ego-browser.png
Terminal=false
Categories=Network;WebBrowser;
MimeType=x-scheme-handler/http;x-scheme-handler/https;
StartupNotify=true
StartupWMClass=EgoBrowser
DESKTOP
chmod 0644 "$PKG/usr/share/applications/ego-browser.desktop" \
	"$PKG/usr/share/icons/hicolor/512x512/apps/ego-browser.png"

cat >"$PKG/usr/share/doc/ego-lite-linux/copyright" <<'COPYRIGHT'
Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/

Files: *
Copyright: 2026 CitroLabs
           2026 MarkusLiang and contributors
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
gzip -9n -c "$PKG/usr/share/doc/ego-lite-linux/copyright" \
	>"$PKG/usr/share/doc/ego-lite-linux/copyright.gz"

INSTALLED_SIZE=$(du -sk "$PKG" | cut -f1)
cat >"$PKG/DEBIAN/control" <<CONTROL
Package: ego-lite-linux
Version: $VERSION
Architecture: amd64
Maintainer: MarkusLiang <noreply@users.noreply.github.com>
Installed-Size: $INSTALLED_SIZE
Section: utils
Priority: optional
Depends: libc6 (>= 2.31), ca-certificates
Recommends: google-chrome-stable | chromium
Homepage: https://github.com/tomato991/ego-lite-linux
Description: Self-contained ego-browser CDP harness for the ego lite browser
 ego-browser drives Chrome over the Chrome DevTools Protocol for AI agents,
 exposing a compact snapshot/ref workflow with task spaces and site skills.
 .
 This package bundles its own Node.js 22 runtime and the ego-browser build
 under /opt/ego-lite-linux, so it does not depend on the system Node.js.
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
		"ego-browser: Chrome or Chromium was not found." \
		"ego-browser: install google-chrome-stable (or chromium) before using it." >&2
fi

if command -v update-desktop-database >/dev/null 2>&1; then
	update-desktop-database /usr/share/applications >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
	gtk-update-icon-cache -f -t /usr/share/icons/hicolor >/dev/null 2>&1 || true
fi

/usr/bin/ego-browser --help || true

exit 0
POSTINST

cat >"$PKG/DEBIAN/prerm" <<'PRERM'
#!/bin/sh
set -e

# Stop the shared Linux host so no Chrome process outlives the package.
/usr/bin/ego-browser stop >/dev/null 2>&1 || true

exit 0
PRERM
chmod 0755 "$PKG/DEBIAN/postinst" "$PKG/DEBIAN/prerm"

mkdir -p "$(dirname "$OUT")"
dpkg-deb --build --root-owner-group "$PKG" "$OUT" >/dev/null
log "Built $OUT ($(du -h "$OUT" | cut -f1))"
