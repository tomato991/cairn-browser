#!/bin/sh
#v1.0 2026.12.02

# Install the experimental Linux host from this repository checkout:
#  - requires Node.js 22+
#  - discovers Chrome/Chromium (or EGO_CHROME_BIN)
#  - builds package/ego-browser when dist/out/index.js is missing
#  - writes ~/.local/bin/ego-browser with a pinned Node.js path

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PKG_DIR="$SCRIPT_DIR/../../../package/ego-browser"
BIN_DIR="$HOME/.local/bin"
HELPER_NAME="ego-browser"
HELPER_PATH="$BIN_DIR/$HELPER_NAME"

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
	for candidate in "${EGO_NODE_BIN:-}" "$HOME/.local/node22/bin/node" "$(command -v node 2>/dev/null || true)"; do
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
	if [ -n "${EGO_CHROME_BIN:-}" ]; then
		if [ -x "$EGO_CHROME_BIN" ]; then
			printf '%s\n' "$EGO_CHROME_BIN"
			return 0
		fi
		if command -v "$EGO_CHROME_BIN" >/dev/null 2>&1; then
			command -v "$EGO_CHROME_BIN"
			return 0
		fi
		die "EGO_CHROME_BIN=$EGO_CHROME_BIN is not an executable file or command on PATH"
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

NODE_BIN=$(find_node22) || die "Node.js 22+ is required. Install it (for example with a version manager or from https://nodejs.org/) or point EGO_NODE_BIN at a Node.js 22 binary."
NODE_DIR=$(dirname "$NODE_BIN")
if [ -x "$NODE_DIR/npm" ]; then
	NPM_BIN="$NODE_DIR/npm"
elif command -v npm >/dev/null 2>&1; then
	NPM_BIN=$(command -v npm)
else
	die "npm was not found next to $NODE_BIN or on PATH"
fi
log "Node.js: $("$NODE_BIN" --version) ($NODE_BIN)"

CHROME_BIN=$(find_chrome) || die "Chrome or Chromium was not found. Install google-chrome or chromium, or set EGO_CHROME_BIN to the browser executable."
log "Browser: $CHROME_BIN $("$CHROME_BIN" --version 2>/dev/null || true)"

[ -f "$PKG_DIR/package.json" ] || die "could not find package/ego-browser at $PKG_DIR; run this script from a clone of the ego-lite repository"
PKG_DIR=$(CDPATH= cd -- "$PKG_DIR" && pwd)

if [ ! -f "$PKG_DIR/dist/out/index.js" ]; then
	log "Building the ego-browser CLI (one-time) ..."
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
	printf '%s\n' "ego-browser: \$CLI is missing; re-run skills/ego-browser/scripts/install-linux.sh" >&2
	exit 1
fi
case "\${1:-}" in
-e | --eval)
	[ "\$#" -ge 2 ] || {
		printf '%s\n' "ego-browser: -e requires a JavaScript argument" >&2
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

log "Verifying $HELPER_PATH --help ..."
HELP=$("$HELPER_PATH" --help) || die "ego-browser --help failed"
printf '%s\n' "$HELP" | head -n 1

log "Installed $HELPER_PATH"

log "Running ego-browser doctor ..."
"$HELPER_PATH" doctor || log "warning: ego-browser doctor reported problems"
case ":$PATH:" in
*":$BIN_DIR:"*) : ;;
*) log "warning: $BIN_DIR is not on PATH; add it to your shell profile" ;;
esac
