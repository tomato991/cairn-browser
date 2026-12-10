#!/usr/bin/env bash
set -euo pipefail

STRIP_ELFS=0
INCLUDE_CJK_LOCALES=1
CLEAN_DEST=0
SRC_DIR=""
DEST_DIR=""

usage() {
  cat <<'EOF'
Usage: extract_runtime_bundle.sh [--strip] [--en-us-only] [--clean] <chromium_out_dir> [dest_dir]

Stages only the allowlisted Cairn Chromium runtime files from <chromium_out_dir>
(e.g. out/Release) into [dest_dir] (default: ~/.local/share/cairn-chromium/release).

Options:
  --strip       Run strip --strip-unneeded on staged ELF binaries
  --en-us-only  Stage only locales/en-US.pak (omit optional zh-CN/zh-TW)
  --clean       Remove existing dest_dir contents before staging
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

total_bytes="$(du -sb "$DEST_DIR" | cut -f1)"
total_human="$(du -sh "$DEST_DIR" | cut -f1)"
echo "Staged Cairn Chromium runtime bundle at ${DEST_DIR} (${total_human}, ${total_bytes} bytes)"
