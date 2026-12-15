#!/usr/bin/env bash
set -euo pipefail

STRIP_ELFS=0
INCLUDE_CJK_LOCALES=1
CLEAN_DEST=0
MACOS_APP=0
AD_HOC_SIGN=0
BRAND_AS_CAIRN=0
ICON=""
ASSETS_DIR=""
SRC_DIR=""
DEST_DIR=""

usage() {
  cat <<'EOF'
Usage: extract_runtime_bundle.sh [options] <chromium_out_dir> [dest_dir]

Stages a complete macOS app or allowlisted Linux runtime from <chromium_out_dir>
(e.g. out/Release) into [dest_dir] (default: ~/.local/share/cairn-chromium/release).

Options:
  --strip       Run strip --strip-unneeded on staged ELF binaries
  --en-us-only  Stage only locales/en-US.pak (omit optional zh-CN/zh-TW)
  --clean       Remove existing dest_dir contents before staging
  --macos-app   Require Cairn.app or Chromium.app (normally auto-detected)
  --assets-dir  Embed a directory containing home.html and studio/3d-studio.html
  --brand-as-cairn  Stage a Cairn.app with Cairn display name and bundle ID
  --icon <file>     Embed an .icns file in the macOS app
  --ad-hoc-sign Sign and verify the staged app using codesign
  -h, --help    Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --strip)
      STRIP_ELFS=1
      shift
      ;;
    --en-us-only)
      INCLUDE_CJK_LOCALES=0
      shift
      ;;
    --clean)
      CLEAN_DEST=1
      shift
      ;;
    --macos-app)
      MACOS_APP=1
      shift
      ;;
    --brand-as-cairn)
      BRAND_AS_CAIRN=1
      shift
      ;;
    --icon)
      if [[ $# -lt 2 || -z "$2" || "$2" == -* ]]; then
        echo "error: --icon requires a file" >&2
        exit 2
      fi
      ICON="$2"
      shift 2
      ;;
    --ad-hoc-sign)
      AD_HOC_SIGN=1
      shift
      ;;
    --assets-dir)
      if [[ $# -lt 2 || -z "$2" || "$2" == -* ]]; then
        echo "error: --assets-dir requires a directory" >&2
        exit 2
      fi
      ASSETS_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      if [[ -z "$SRC_DIR" ]]; then
        SRC_DIR="$1"
      elif [[ -z "$DEST_DIR" ]]; then
        DEST_DIR="$1"
      else
        echo "error: unexpected extra argument: $1" >&2
        usage >&2
        exit 2
      fi
      shift
      ;;
  esac
done

if [[ -z "$SRC_DIR" ]]; then
  echo "error: missing <chromium_out_dir> argument" >&2
  usage >&2
  exit 2
fi

if [[ -z "$DEST_DIR" ]]; then
  DEST_DIR="${HOME}/.local/share/cairn-chromium/release"
fi

if [[ ! -d "$SRC_DIR" ]]; then
  echo "error: Chromium output directory does not exist: $SRC_DIR" >&2
  exit 1
fi

fail() {
  echo "error: $*" >&2
  exit 1
}

# Resolve the existing prefix before mkdir, so even a not-yet-created
# ~/Applications reached through an alias is protected in both modes.
guard_clean_destination() {
  local dest="$DEST_DIR" home root suffix="" leaf
  [[ -n "${HOME:-}" && ! -L "$dest" ]] || fail "unsafe --clean destination"
  home="$(CDPATH= cd -P "$HOME" && pwd -P)" || fail "cannot resolve HOME"
  [[ "$dest" == /* ]] || dest="$(pwd -P)/$dest"
  while [[ ! -d "$dest" ]]; do
    [[ ! -e "$dest" && ! -L "$dest" ]] || fail "unsafe --clean path"
    leaf="${dest##*/}"
    [[ "$leaf" != .. ]] || fail "ambiguous --clean path"
    if [[ -n "$leaf" && "$leaf" != . ]]; then
      suffix="/$leaf$suffix"
    fi
    dest="${dest%/*}"
    dest="${dest:-/}"
  done
  dest="$(CDPATH= cd -P "$dest" && pwd -P)" || fail "cannot resolve --clean path"
  dest="${dest%/}$suffix"
  dest="${dest:-/}"
  for root in / /Applications /System/Applications /usr /usr/local /opt "$home" "$home/Applications"; do
    if [[ "$dest" == "$root" || "$dest" -ef "$root" ]]; then
      fail "refusing to clean shared directory: $dest"
    fi
  done
}

if [[ $CLEAN_DEST == 1 ]]; then
  guard_clean_destination
fi

report_size() {
  local target="$1" total_bytes total_human
  if ! total_bytes="$(du -s --bytes "$target" 2>/dev/null | cut -f1)"; then
    total_bytes=$(( $(du -sk "$target" | cut -f1) * 1024 ))
  fi
  total_human="$(du -sh "$target" | cut -f1)"
  echo "Staged Cairn Chromium runtime bundle at $target ($total_human, $total_bytes bytes)"
}

update_app_plist() {
  python3 - "$1" "$BRAND_AS_CAIRN" "$ICON" <<'PYTHON'
import os
import plistlib
import re
import stat
import sys
import tempfile
from pathlib import Path

def brand_value(key, value):
    # The version string's localized copyright follows the first product name.
    if key == "CFBundleGetInfoString":
        return re.sub(r"^Chromium\b", "Cairn", value)
    if (key in ("CFBundleDisplayName", "CFBundleName", "Chromium Shortcut") or
            key.endswith("UsageDescription")):
        return value.replace("Chromium", "Cairn")
    return value


def brand_strings(path):
    raw = path.read_bytes()
    if raw.startswith((b"bplist00", b"<?xml", b"<plist")):
        fmt = plistlib.FMT_BINARY if raw.startswith(b"bplist00") else plistlib.FMT_XML
        values = plistlib.loads(raw)
        updated = {key: brand_value(key, value) for key, value in values.items()}
        path.write_bytes(plistlib.dumps(updated, fmt=fmt))
        return

    # Chromium bundles use OpenStep .strings. Preserve encoding, lookup keys,
    # comments and escaped quotes; only rewrite selected display values.
    codec = ("utf-16-le" if raw.startswith(b"\xff\xfe") else
             "utf-16-be" if raw.startswith(b"\xfe\xff") else "utf-8")
    pair = re.compile(r'(?m)^([\ufeff \t]*("[^"]+"|\w+)\s*=\s*")((?:[^"\\]|\\.)*)("\s*;)')
    def replace(match):
        prefix, key, value, tail = match.groups()
        return prefix + brand_value(key.strip('"'), value) + tail
    path.write_bytes(pair.sub(replace, raw.decode(codec)).encode(codec))


path = Path(sys.argv[1])
raw = path.read_bytes()
data = plistlib.loads(raw)
if sys.argv[2] == "1":
    data.update(CFBundleDisplayName="Cairn", CFBundleName="Cairn",
                CFBundleIdentifier="com.cairn.browser",
                CrProductDirName="Cairn/Chromium")
    data.pop("LSHasLocalizedDisplayName", None)
    if sys.argv[3]:
        data.pop("CFBundleIconName", None)
    for locale in (path.parent / "Resources").glob("*.lproj"):
        strings = locale / "InfoPlist.strings"
        if locale.is_symlink() or strings.is_symlink():
            sys.exit("unsafe localized strings symlink")
        if strings.is_file():
            brand_strings(strings)
if sys.argv[3]:
    data["CFBundleIconFile"] = "cairn.icns"
fmt = plistlib.FMT_BINARY if raw.startswith(b"bplist00") else plistlib.FMT_XML
with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
    plistlib.dump(data, out, fmt=fmt)
os.chmod(out.name, stat.S_IMODE(path.stat().st_mode))
os.replace(out.name, path)
PYTHON
}

stage_app() {
  local name="$1" app="$SRC_DIR/$1.app" contents="$SRC_DIR/$1.app/Contents"
  local exe="$contents/MacOS/$name" input dest resources staged_name="$1"
  if [[ "$name" == Cairn && ! -e "$exe" ]]; then
    exe="$contents/MacOS/Chromium"
  fi
  if [[ $BRAND_AS_CAIRN == 1 ]]; then
    staged_name=Cairn
  fi
  if [[ -n "$ICON" ]]; then
    [[ "$ICON" == *.icns && -f "$ICON" && -r "$ICON" ]] ||
      fail "expected a readable .icns file: $ICON"
  fi
  if [[ $BRAND_AS_CAIRN == 1 || -n "$ICON" ]]; then
    [[ ! -L "$contents/Info.plist" ]] || fail "unsafe Info.plist symlink"
    command -v python3 >/dev/null || fail "python3 not found"
  fi
  if [[ $BRAND_AS_CAIRN == 1 || -n "$ASSETS_DIR" || -n "$ICON" ]]; then
    [[ ! -L "$contents/Resources" ]] || fail "unsafe Resources symlink"
  fi
  [[ ! -L "$app" && ! -L "$contents" && -f "$contents/Info.plist" &&
     -f "$exe" && -x "$exe" ]] || fail "incomplete app: $app"
  [[ $STRIP_ELFS == 0 && $INCLUDE_CJK_LOCALES == 1 ]] ||
    fail "--strip and --en-us-only are Linux-only"
  if [[ -n "$ASSETS_DIR" ]]; then
    [[ -f "$ASSETS_DIR/home.html" && -f "$ASSETS_DIR/studio/3d-studio.html" ]] ||
      fail "missing home.html or studio/3d-studio.html in $ASSETS_DIR"
  fi
  if [[ $AD_HOC_SIGN == 1 ]]; then
    command -v codesign >/dev/null || fail "codesign not found"
  fi

  [[ ! -L "$DEST_DIR" ]] || fail "unsafe app destination symlink"
  mkdir -p "$DEST_DIR"
  dest="$(CDPATH= cd -P "$DEST_DIR" && pwd -P)"
  [[ "$dest" != / && "$dest" != "$HOME" ]] || fail "unsafe app destination"
  for input in "$app" "$ASSETS_DIR"; do
    [[ -n "$input" ]] || continue
    input="$(CDPATH= cd "$input" && pwd -P)"
    [[ "$dest/" != "$input/"* && "$input/" != "$dest/"* ]] ||
      fail "overlapping input and destination"
  done
  stage="$(mktemp -d "$dest/.cairn.XXXXXXXX")"
  trap 'rm -rf "$stage"' EXIT
  cp -a "$app" "$stage/$staged_name.app"
  app="$stage/$staged_name.app"
  if [[ -n "$ASSETS_DIR" ]]; then
    resources="$app/Contents/Resources/cairn-assets"
    rm -rf "$resources"
    mkdir -p "$resources"
    cp -a "$ASSETS_DIR/." "$resources/"
    [[ -f "$resources/home.html" && -f "$resources/studio/3d-studio.html" ]] ||
      fail "incomplete staged assets"
  fi
  if [[ -n "$ICON" ]]; then
    resources="$app/Contents/Resources"
    mkdir -p "$resources"
    rm -f "$resources/cairn.icns"
    cp -L "$ICON" "$resources/cairn.icns"
    if [[ $BRAND_AS_CAIRN == 1 ]]; then
      rm -f "$resources/Assets.car" "$resources/app.icns"
      cp "$resources/cairn.icns" "$resources/app.icns"
    fi
  fi
  if [[ $BRAND_AS_CAIRN == 1 || -n "$ICON" ]]; then
    update_app_plist "$app/Contents/Info.plist"
  fi
  if [[ $AD_HOC_SIGN == 1 ]]; then
    codesign --force --deep --sign - "$app"
    codesign --verify --deep --strict "$app"
  fi
  if [[ $CLEAN_DEST == 1 ]]; then
    [[ "$(pwd -P)/" != "$dest/"* ]] || fail "refusing to clean working directory"
    shopt -s dotglob
    for input in "$dest"/*; do
      [[ "$input" == "$stage" ]] || rm -rf "$input"
    done
  elif [[ -e "$dest/$staged_name.app" || -L "$dest/$staged_name.app" ]]; then
    mv "$dest/$staged_name.app" "$stage/previous"
  fi
  if ! mv "$app" "$dest/"; then
    trap - EXIT
    if [[ -e "$stage/previous" || -L "$stage/previous" ]]; then
      mv "$stage/previous" "$dest/$staged_name.app"
    fi
    fail "cannot publish staged app: $app"
  fi
  rm -rf "$stage"
  trap - EXIT
  report_size "$dest/$staged_name.app"
}

for name in Cairn Chromium; do
  contents="$SRC_DIR/$name.app/Contents"
  if [[ -d "$contents/MacOS" && -d "$contents/Frameworks" ]]; then
    stage_app "$name"
    exit 0
  fi
done
if [[ $MACOS_APP == 1 || $AD_HOC_SIGN == 1 || $BRAND_AS_CAIRN == 1 ||
      -n "$ASSETS_DIR" || -n "$ICON" ]]; then
  fail "expected a Cairn.app or Chromium.app with MacOS and Frameworks"
fi

REQUIRED_EXES=(
  chrome
  chrome_crashpad_handler
  libEGL.so
  libGLESv2.so
  libvk_swiftshader.so
)

REQUIRED_DATA=(
  icudtl.dat
  vk_swiftshader_icd.json
  v8_context_snapshot.bin
  locales/en-US.pak
)

for rel in "${REQUIRED_EXES[@]}" "${REQUIRED_DATA[@]}"; do
  if [[ ! -f "${SRC_DIR}/${rel}" ]]; then
    echo "error: missing required runtime file: ${SRC_DIR}/${rel}" >&2
    exit 1
  fi
done

if [[ ! -x "${SRC_DIR}/chrome" ]]; then
  echo "error: chrome binary is not executable: ${SRC_DIR}/chrome" >&2
  exit 1
fi

shopt -s nullglob
PAK_FILES=("${SRC_DIR}"/*.pak)
shopt -u nullglob

if [[ ${#PAK_FILES[@]} -eq 0 ]]; then
  echo "error: missing top-level *.pak resource files in ${SRC_DIR}" >&2
  exit 1
fi

if [[ "$CLEAN_DEST" -eq 1 ]]; then
  rm -rf "$DEST_DIR"
fi

mkdir -p "${DEST_DIR}/locales"

for rel in "${REQUIRED_EXES[@]}"; do
  cp -f "${SRC_DIR}/${rel}" "${DEST_DIR}/${rel}"
  chmod 0755 "${DEST_DIR}/${rel}"
done

for rel in "${REQUIRED_DATA[@]}"; do
  cp -f "${SRC_DIR}/${rel}" "${DEST_DIR}/${rel}"
  chmod 0644 "${DEST_DIR}/${rel}"
done

for pak in "${PAK_FILES[@]}"; do
  base="$(basename "$pak")"
  cp -f "$pak" "${DEST_DIR}/${base}"
  chmod 0644 "${DEST_DIR}/${base}"
done

if [[ "$INCLUDE_CJK_LOCALES" -eq 1 ]]; then
  for loc in zh-CN.pak zh-TW.pak; do
    if [[ -f "${SRC_DIR}/locales/${loc}" ]]; then
      cp -f "${SRC_DIR}/locales/${loc}" "${DEST_DIR}/locales/${loc}"
      chmod 0644 "${DEST_DIR}/locales/${loc}"
    fi
  done
fi

if [[ "$STRIP_ELFS" -eq 1 ]]; then
  if ! command -v strip >/dev/null 2>&1; then
    echo "error: --strip requested but 'strip' command was not found" >&2
    exit 1
  fi
  for rel in "${REQUIRED_EXES[@]}"; do
    target_path="${DEST_DIR}/${rel}"
    magic="$(dd if="$target_path" bs=1 count=4 2>/dev/null | od -An -tx1 | tr -d ' \n')"
    if [[ "$magic" == "7f454c46" ]]; then
      chmod u+w "$target_path"
      strip --strip-unneeded "$target_path"
      chmod 0755 "$target_path"
    fi
  done
fi

for rel in "${REQUIRED_EXES[@]}" "${REQUIRED_DATA[@]}"; do
  if [[ ! -f "${DEST_DIR}/${rel}" ]]; then
    echo "error: verification failed, missing staged file: ${DEST_DIR}/${rel}" >&2
    exit 1
  fi
done

if [[ ! -x "${DEST_DIR}/chrome" ]]; then
  echo "error: verification failed, staged chrome is not executable: ${DEST_DIR}/chrome" >&2
  exit 1
fi

report_size "$DEST_DIR"
