#!/usr/bin/env bash
set -euo pipefail

installer=$1
test -f "$installer"
staging=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/openborg-macos.XXXXXX")
mount=$staging/image
mkdir "$mount"
mounted=false
cleanup() {
  if [[ "$mounted" == true ]]; then
    hdiutil detach "$mount" >/dev/null || return
  fi
  rm -rf "$staging"
}
trap cleanup EXIT
hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$installer" >/dev/null
mounted=true
ditto "$mount/OpenBorg.app" "$staging/OpenBorg.app"
hdiutil detach "$mount" >/dev/null
mounted=false

desktop=$staging/OpenBorg.app/Contents/MacOS/OpenBorg
test -x "$desktop"
test "$(lipo -archs "$desktop")" = "$(uname -m)"
OPENBORG_TEST_DESKTOP_PATH="$desktop" node --test tests/desktop-package.test.mjs
