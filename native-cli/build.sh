#!/usr/bin/env bash
# Build the C23 native arcmira CLI linked against system libcurl.
# Any compiler warning fails the build (-Wall -Wextra -Werror).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

mkdir -p target

CC="${CC:-clang}"
OS="$(uname -s)"

SRC=(
  src/main.c
  src/cli.c
  src/commands.c
  src/request.c
  src/format.c
  src/http.c
  src/json.c
  src/num.c
  src/parse.c
  src/sidx.c
  src/base.c
  src/text.c
)

COMMON_FLAGS=(
  -std=c23
  -DARCMIRA_USE_LIBCURL
  -D_DEFAULT_SOURCE
  -D_POSIX_C_SOURCE=200809L
  -Wall
  -Wextra
  -Werror
)

if [ "$OS" = "Darwin" ]; then
  COMMON_FLAGS+=(-mmacosx-version-min="${MACOS_MIN_VERSION:-14.0}")
fi

RELEASE_FLAGS=(-O3)
if [ "$OS" = "Darwin" ]; then
  RELEASE_FLAGS+=(-Wl,-S)
elif [ "$OS" = "Linux" ]; then
  RELEASE_FLAGS+=(-Wl,-s)
fi

if [ -n "${NATIVE_EXTRA_CFLAGS:-}" ]; then
  # shellcheck disable=SC2206
  RELEASE_FLAGS+=($NATIVE_EXTRA_CFLAGS)
fi

LIBS=(-lcurl -lm)

WITH_SANITIZERS=0
for arg in "$@"; do
  case "$arg" in
    --with-sanitizers) WITH_SANITIZERS=1 ;;
    *)
      echo "usage: $0 [--with-sanitizers]" >&2
      exit 2
      ;;
  esac
done

report_bin() {
  local name="$1"
  local path="$2"
  local raw gz
  raw=$(wc -c < "$path" | tr -d ' ')
  gz=$(gzip -9c "$path" | wc -c | tr -d ' ')
  printf '%-24s %8d bytes  %7d gz9\n' "$name" "$raw" "$gz"
}

"$CC" "${COMMON_FLAGS[@]}" "${RELEASE_FLAGS[@]}" "${SRC[@]}" "${LIBS[@]}" -o target/arcmira-native
report_bin "arcmira-native" target/arcmira-native

if [ "$WITH_SANITIZERS" = "1" ] || [ "${BUILD_SANITIZERS:-0}" = "1" ]; then
  "$CC" "${COMMON_FLAGS[@]}" -O1 -g -fsanitize=address,undefined -fno-sanitize-recover=all \
    "${SRC[@]}" "${LIBS[@]}" -o target/arcmira-native-asan
  report_bin "arcmira-native-asan" target/arcmira-native-asan
fi

rm -rf target/*.dSYM
