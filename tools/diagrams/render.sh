#!/bin/sh
# docs/assets の PNG を作り直す。
#   CHROME=<headless Chromium> FONTCONFIG_FILE=<Inter と Noto Sans CJK JP を含む fonts.conf> tools/diagrams/render.sh
set -eu
: "${CHROME:?headless Chromium のパスを指定する}"
: "${FONTCONFIG_FILE:?Inter と Noto Sans CJK JP を読める fonts.conf を指定する}"
export FONTCONFIG_FILE
here=$(cd "$(dirname "$0")" && pwd)
out=$(cd "$here/../../docs/assets" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
shot() {
  python3 -I "$here/$1.py" "$tmp/$1.html"
  "$CHROME" --headless --disable-gpu --hide-scrollbars --force-device-scale-factor=2 \
    --window-size="$3" --screenshot="$out/$2.png" "file://$tmp/$1.html" 2>/dev/null
}
shot arch architecture 2240,1580
shot loops loops 1680,1060
