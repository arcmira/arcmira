#!/usr/bin/env bash
# Pinned, SHA-256-verified Blood toolchain installer for CI & release runners.
# Keeps CI reproducible and caches cleanly under ~/.local/blood.
set -euo pipefail

VER="${BLOOD_VERSION:-0.0.23}"
DEST="${BLOOD_INSTALL_DIR:-$HOME/.local/blood}"

if [ -x "$DEST/blood" ] && "$DEST/blood" --version 2>/dev/null | grep -q "blood $VER "; then
  echo "blood $VER already cached at $DEST"
  exit 0
fi

PLATFORM="$(uname -sm)"
case "$PLATFORM" in
  "Darwin arm64")
    HOST="macos-arm64"
    PINNED_SHA="f211878a859e2c230a952092a10b07979783afc18d68ab321f4ea927c3e34355"
    ;;
  "Linux x86_64")
    HOST="linux-x86_64"
    PINNED_SHA="22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a"
    ;;
  "Linux aarch64")
    HOST="linux-arm64"
    PINNED_SHA="d91624e00ac7560d213b17b6e0e44bd147710971a15a4fbd6985bf6efb506d7e"
    ;;
  *)
    echo "unsupported platform for Blood $VER: $PLATFORM" >&2
    exit 1
    ;;
esac

ARCHIVE="blood-${VER}-${HOST}.tar.gz"
BASE="https://github.com/anomalyco/blood/releases/download/v${VER}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/blood-ci.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

curl -fsSL "$BASE/$ARCHIVE" -o "$TMP/$ARCHIVE"

(
  cd "$TMP"
  if [ "$VER" = "0.0.23" ]; then
    printf '%s  %s\n' "$PINNED_SHA" "$ARCHIVE" > archive.sha256
  else
    curl -fsSL "$BASE/SHA256SUMS.txt" -o SHA256SUMS.txt
    grep "  ${ARCHIVE}\$" SHA256SUMS.txt > archive.sha256
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c archive.sha256
  else
    shasum -a 256 -c archive.sha256
  fi
)

mkdir -p "$TMP/install" "$(dirname "$DEST")"
tar -xzf "$TMP/$ARCHIVE" -C "$TMP/install"
if [ ! -x "$TMP/install/blood" ] || [ ! -s "$TMP/install/std-store/sysroot.k2" ]; then
  echo "invalid Blood archive layout (missing blood or std-store/sysroot.k2)" >&2
  exit 1
fi

rm -rf "$DEST"
mv "$TMP/install" "$DEST"
"$DEST/blood" --version
