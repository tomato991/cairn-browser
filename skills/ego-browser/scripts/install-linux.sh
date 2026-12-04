#!/bin/sh
#v1.1 2026.12.03

# Install Cairn (the Linux Chrome/CDP host) from this repository checkout:
#  - requires Node.js 22+
#  - discovers Chrome/Chromium (or CAIRN_CHROME_BIN)
#  - builds package/cairn when dist/out/index.js is missing
#  - writes ~/.local/bin/cairn with a pinned Node.js path
#  - with --with-ego-alias, also writes ~/.local/bin/ego-browser as a shim
#    that forwards to cairn (it is not a symlink)

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PKG_DIR="$SCRIPT_DIR/../../../package/cairn"
BIN_DIR="$HOME/.local/bin"
HELPER_NAME="cairn"
HELPER_PATH="$BIN_DIR/$HELPER_NAME"
COMPAT_NAME="ego-browser"
COMPAT_PATH="$BIN_DIR/$COMPAT_NAME"
WITH_EGO_ALIAS=0

for arg in "$@"; do
	case "$arg" in
	--with-ego-alias) WITH_EGO_ALIAS=1 ;;
	-h | --help)
		printf '%s\n' "usage: install-linux.sh [--with-ego-alias]"
		exit 0
		;;
	*)
		printf '%s\n' "error: unknown argument: $arg" >&2
		exit 2
		;;
	esac
done

log() {
	printf '%s\n' "$*" >&2
}

die() {
	log "error: $*"
	exit 1
}

node_major() {
	"$1" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true
}

find_node22() {
	for candidate in "${CAIRN_NODE_BIN:-}" "${EGO_NODE_BIN:-}" "$HOME/.local/node22/bin/node" "$(command -v node 2>/dev/null || true)"; do
		[ -n "$candidate" ] || continue
		[ -x "$candidate" ] || continue
		major=$(node_major "$candidate")
		[ -n "$major" ] || continue
		if [ "$major" -ge 22 ]; then
			printf '%s\n' "$candidate"
			return 0
		fi
	done
	return 1
}

find_chrome() {
	if [ -n "${CAIRN_CHROME_BIN:-${EGO_CHROME_BIN:-}}" ]; then
		CHROME_SETTING=${CAIRN_CHROME_BIN:-${EGO_CHROME_BIN:-}}
		if [ -x "$CHROME_SETTING" ]; then
			printf '%s\n' "$CHROME_SETTING"
			return 0
		fi
		if command -v "$CHROME_SETTING" >/dev/null 2>&1; then
			command -v "$CHROME_SETTING"
			return 0
		fi
		die "CAIRN_CHROME_BIN=$CHROME_SETTING is not an executable file or command on PATH"
	fi
	for bin in google-chrome google-chrome-stable chromium chromium-browser; do
		if command -v "$bin" >/dev/null 2>&1; then
			command -v "$bin"
			return 0
		fi
	done
	for bin in /snap/bin/chromium /snap/bin/google-chrome; do
		if [ -x "$bin" ]; then
			printf '%s\n' "$bin"
			return 0
		fi
	done
	return 1
}

NODE_BIN=$(find_node22) || die "Node.js 22+ is required. Install it (for example with a version manager or from https://nodejs.org/) or point CAIRN_NODE_BIN at a Node.js 22 binary."
NODE_DIR=$(dirname "$NODE_BIN")
if [ -x "$NODE_DIR/npm" ]; then
	NPM_BIN="$NODE_DIR/npm"
elif command -v npm >/dev/null 2>&1; then
	NPM_BIN=$(command -v npm)
else
	die "npm was not found next to $NODE_BIN or on PATH"
fi
log "Node.js: $("$NODE_BIN" --version) ($NODE_BIN)"

CHROME_BIN=$(find_chrome) || die "Chrome or Chromium was not found. Install google-chrome or chromium, or set CAIRN_CHROME_BIN to the browser executable."
log "Browser: $CHROME_BIN $("$CHROME_BIN" --version 2>/dev/null || true)"

[ -f "$PKG_DIR/package.json" ] || die "could not find package/cairn at $PKG_DIR; run this script from a clone of the Cairn repository"
PKG_DIR=$(CDPATH= cd -- "$PKG_DIR" && pwd)

if [ ! -f "$PKG_DIR/dist/out/index.js" ]; then
	log "Building the Cairn CLI (one-time) ..."
	if [ ! -d "$PKG_DIR/node_modules" ]; then
		(cd "$PKG_DIR" && PATH="$NODE_DIR:$PATH" "$NPM_BIN" ci --ignore-scripts --no-audit --no-fund) ||
			die "npm ci failed in $PKG_DIR"
	fi
	(cd "$PKG_DIR" && PATH="$NODE_DIR:$PATH" "$NPM_BIN" run build) ||
		die "npm run build failed in $PKG_DIR"
fi
[ -f "$PKG_DIR/dist/out/index.js" ] || die "build finished but $PKG_DIR/dist/out/index.js is missing"

mkdir -p "$BIN_DIR"
cat >"$HELPER_PATH" <<SHIM
#!/bin/sh
set -eu
NODE_BIN="$NODE_BIN"
CLI="$PKG_DIR/dist/out/index.js"
if [ ! -f "\$CLI" ]; then
	printf '%s\n' "cairn: \$CLI is missing; re-run skills/ego-browser/scripts/install-linux.sh" >&2
	exit 1
fi
case "\${1:-}" in
-e | --eval)
	[ "\$#" -ge 2 ] || {
		printf '%s\n' "cairn: -e requires a JavaScript argument" >&2
		exit 2
	}
	code=\$2
	shift 2
	printf '%s\n' "\$code" | "\$NODE_BIN" "\$CLI"
	exit \$?
	;;
nodejs)
	shift
	exec "\$NODE_BIN" "\$CLI" "\$@"
	;;
esac
exec "\$NODE_BIN" "\$CLI" "\$@"
SHIM
chmod +x "$HELPER_PATH"

if [ "$WITH_EGO_ALIAS" = "1" ]; then
	# Replace any old symlink first: writing through it would overwrite cairn.
	rm -f "$COMPAT_PATH"
	cat >"$COMPAT_PATH" <<COMPAT
#!/bin/sh
set -eu
if [ ! -x "$HELPER_PATH" ]; then
	printf '%s\n' "ego-browser: $HELPER_PATH is missing; reinstall cairn" >&2
	exit 127
fi
exec "$HELPER_PATH" "\$@"
COMPAT
	chmod +x "$COMPAT_PATH"
fi

log "Verifying $HELPER_PATH --help ..."
HELP=$("$HELPER_PATH" --help) || die "cairn --help failed"
printf '%s\n' "$HELP" | head -n 1

if [ "$WITH_EGO_ALIAS" = "1" ]; then
	log "Installed $HELPER_PATH (ego-browser shim: $COMPAT_PATH)"
else
	log "Installed $HELPER_PATH (add --with-ego-alias for the ego-browser shim)"
fi

log "Running cairn doctor ..."
"$HELPER_PATH" doctor || log "warning: cairn doctor reported problems"

APPS_DIR="$HOME/.local/share/applications"
ICON_DIR="$HOME/.local/share/icons/hicolor/scalable/apps"
ICON_PATH="$ICON_DIR/cairn.svg"
DESKTOP_PATH="$APPS_DIR/cairn.desktop"
LOGO="$SCRIPT_DIR/../../../docs/assets/cairn.svg"
if [ -f "$LOGO" ]; then
	mkdir -p "$APPS_DIR" "$ICON_DIR"
	# Remove the pre-Cairn desktop entry and icon so launchers do not show both.
	rm -f "$APPS_DIR/ego-browser.desktop" \
		"$HOME/.local/share/icons/hicolor/512x512/apps/ego-browser.png"
	cp "$LOGO" "$ICON_PATH"
	cat >"$DESKTOP_PATH" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Cairn
Comment=Browser automation runtime for AI agents (ego-browser compatible)
Exec="$HELPER_PATH" open %u
Icon=cairn
Terminal=false
Categories=Network;WebBrowser;
MimeType=x-scheme-handler/http;x-scheme-handler/https;
StartupNotify=true
StartupWMClass=Cairn
DESKTOP
	chmod 0644 "$DESKTOP_PATH" "$ICON_PATH"
	for icon_size in 128 256 512; do
		PNG_SRC="$PKG_DIR/assets/cairn-${icon_size}.png"
		PNG_DIR="$HOME/.local/share/icons/hicolor/${icon_size}x${icon_size}/apps"
		PNG_DST="$PNG_DIR/cairn.png"
		if [ -f "$PNG_SRC" ]; then
			mkdir -p "$PNG_DIR"
			cp "$PNG_SRC" "$PNG_DST"
			chmod 0644 "$PNG_DST"
		fi
	done
	if command -v desktop-file-validate >/dev/null 2>&1; then
		desktop-file-validate "$DESKTOP_PATH" || log "warning: desktop-file-validate reported issues"
	fi
	if command -v gtk-update-icon-cache >/dev/null 2>&1; then
		gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" >/dev/null 2>&1 ||
			log "warning: gtk-update-icon-cache failed"
	fi
	if command -v update-desktop-database >/dev/null 2>&1; then
		update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || log "warning: update-desktop-database failed"
	fi
	log "Installed menu entry $DESKTOP_PATH"
else
	log "warning: $LOGO is missing; skipped the desktop entry"
fi

case ":$PATH:" in
*":$BIN_DIR:"*) : ;;
*) log "warning: $BIN_DIR is not on PATH; add it to your shell profile" ;;
esac
